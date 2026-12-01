import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useState, useMemo, useEffect, useRef } from "react";
import { useSuspenseQuery, queryOptions, useQueryClient } from "@tanstack/react-query";
import { getCustomerPage, listProducts, submitOrder, addOnToOrder, changeOrder } from "@/lib/bakery.functions";
import { primeAlertAudio, shoutAlert, stopAlert } from "@/lib/alertSound";
import {
  pushSupported, getExistingSubscription, subscribeToPush, unsubscribeFromPush, subscriptionToKeys,
} from "@/lib/push";
import { subscribeToOrderReminders, unsubscribeFromOrderReminders } from "@/lib/pushReminders.functions";
import { OrdersClosingAlertModal } from "@/components/OrdersClosingAlertModal";
import { NotificationsPrompt } from "@/components/NotificationsPrompt";

const SNOOZE_MS = 5 * 60 * 1000;

const customerPageQuery = (slug: string) =>
  queryOptions({
    queryKey: ["customer-page", slug],
    queryFn: () => getCustomerPage({ data: { slug } }),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });

const allProductsQuery = queryOptions({
  queryKey: ["products"],
  queryFn: () => listProducts(),
});

export const Route = createFileRoute("/order/$slug")({
  head: ({ params }) => ({ meta: [{ title: `Order — ${params.slug} · Portugal Bakery` }] }),
  loader: async ({ params, context }) => {
    const page = await context.queryClient.ensureQueryData(customerPageQuery(params.slug));
    if (!page) throw notFound();
  },
  notFoundComponent: () => (
    <div className="min-h-screen flex items-center justify-center bg-[#fdf8f1] p-6 text-center">
      <div>
        <h1 className="text-2xl font-bold mb-2">Customer not found</h1>
        <Link to="/" className="text-[var(--accent)] underline">Back home</Link>
      </div>
    </div>
  ),
  errorComponent: ({ error }) => (
    <div className="p-6 text-center text-red-700">Failed to load: {error.message}</div>
  ),
  component: OrderPage,
});

// ---------------------------------------------------------------------------
// Next delivery date
//
// Orders are always placed "for tomorrow" — except no deliveries go out on
// Sunday. So an order placed on Saturday is for Monday (skip Sunday), not
// Sunday. Every other day of the week behaves as before (tomorrow).
// ---------------------------------------------------------------------------
function getNextDeliveryDate(): Date {
  const d = new Date();
  const dow = d.getDay(); // 0=Sunday … 6=Saturday
  const addDays = dow === 6 ? 2 : 1; // Saturday -> skip Sunday, land on Monday
  d.setDate(d.getDate() + addDays);
  return d;
}

/**
 * Tomorrow's YYYY-MM-DD in Africa/Johannesburg timezone, matching
 * tomorrowISOInBakeryTimezone() on the server (used for order_submissions.for_date).
 */
function tomorrowISO(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Johannesburg",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";
  const year = parseInt(get("year"), 10);
  const month = parseInt(get("month"), 10);
  const day = parseInt(get("day"), 10);
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
  return tomorrow.toISOString().slice(0, 10);
}
function tomorrowLabel() {
  return getNextDeliveryDate().toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}
function dateLabel(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: "long", year: "numeric", month: "long", day: "numeric",
  });
}

type LineKey = string;
type Mode = "default" | "addon";

function lineKeyForRegular(r: {
  sheet_row: number;
  product?: { id?: string | null; name?: string | null } | null;
}): LineKey {
  if (r.product?.id) return `p:${r.product.id}`;
  if (r.product?.name) return `n:${r.product.name.trim().toLowerCase()}`;
  return `r:${r.sheet_row}`;
}

const KOTA_ONLY_PREFIXES = ["rolls kota", "kota"];

// Products that should only be visible/orderable by Mediterranean or Rio
// Douro customers (e.g. "ROLLS RIO/MED").
const RIO_MED_ONLY_PREFIXES = ["rolls rio/med", "rio/med"];

// Max number of distinct product lines (qty > 0) allowed in a single order.
// Ordering a large quantity of ONE product only uses a single slot.
const PRODUCT_LIMIT = 20;

function isKotaOnlyProduct(name: string | undefined | null) {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return false;
  return KOTA_ONLY_PREFIXES.some((prefix) => n.startsWith(prefix));
}

function isRioMedOnlyProduct(name: string | undefined | null) {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return false;
  return RIO_MED_ONLY_PREFIXES.some((prefix) => n.startsWith(prefix)) || n.includes("rio/med");
}

// Customers allowed to see/order the Rio/Med-only products. Matching is a
// case-insensitive substring check against the customer's name, so it
// covers name variants automatically.
//
// FIXED: previously checked "mediteran" (single r) and "rio dourro"
// (double r) — neither of which actually appears in "Mediterranean
// Fisheries" or "Rio Douro", so the product was silently hidden from
// EVERY customer, including the two it was meant for.
function isRioMedCustomer(customerName: string) {
  const n = customerName.trim().toLowerCase();
  return n.includes("mediterranean") || n.includes("rio douro");
}

// ---------------------------------------------------------------------------
// Delivery-day ordering restrictions
//
// A handful of customers are locked to specific delivery agreements — they
// can only submit an order on the day *before* their delivery day (since
// orders in this app are always placed "for tomorrow"). Matching is done by
// a case-insensitive substring check against the customer's name so it
// covers name variants automatically (e.g. "Rapido Nossa Cassa" matches the
// same "nossa cassa" rule as "Nossa Cassa").
//
// DAY_NAMES / getDay(): 0=Sunday … 6=Saturday.
// `days` below are the days it's OK to PLACE an order (i.e. the day before
// the matching delivery day), not the delivery day itself:
//   - Delivery Mon/Wed/Fri  -> order on Sun/Tue/Thu
//   - Delivery Tue/Thu/Sat  -> order on Mon/Wed/Fri
//   - Delivery Mon/Thu      -> order on Sat/Sun/Wed (Sat and Sun both land
//     on Monday delivery — same "skip Sunday" rule every customer gets)
// ---------------------------------------------------------------------------

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

type OrderSchedule = { days: number[]; deliveryDays: string };

const ORDER_SCHEDULES: Array<{ match: (name: string) => boolean; schedule: OrderSchedule }> = [
  {
    match: (n) => ["dalpark", "carnival", "lambton"].some((k) => n.includes(k)),
    schedule: { days: [0, 2, 4], deliveryDays: "Mon/Wed/Fri" }, // order Sun/Tue/Thu
  },
  {
    match: (n) => n.includes("braza"),
    schedule: { days: [1, 3, 5], deliveryDays: "Tue/Thu/Sat" }, // order Mon/Wed/Fri
  },
  {
    // Excludes "... FOUR WAYS" — that's a different customer that happens
    // to share the "Nossa Cassa" name but should order normally, with no
    // day restriction.
    match: (n) => (n.includes("rapido") || n.includes("nossa cassa")) && !n.includes("four ways"),
    schedule: { days: [0, 3, 6], deliveryDays: "Mon/Thu" }, // order Sun/Wed/Sat
  },
];

function getOrderSchedule(customerName: string): OrderSchedule | null {
  const n = customerName.trim().toLowerCase();
  for (const rule of ORDER_SCHEDULES) {
    if (rule.match(n)) return rule.schedule;
  }
  return null;
}

function nextAllowedOrderDay(days: number[], today: number): string {
  for (let i = 1; i <= 7; i++) {
    const d = (today + i) % 7;
    if (days.includes(d)) return DAY_NAMES[d];
  }
  return DAY_NAMES[days[0]];
}

function OrderPage() {
  const { slug } = Route.useParams();
  const qc = useQueryClient();
  const { data: page } = useSuspenseQuery(customerPageQuery(slug));
  const customer = page!.customer;
  const regularsAll = page!.regulars;
  const rawTodayOrder = page!.todayOrder;
  const hasPriorOrders = page!.hasPriorOrders;
  const history = page!.history;

  // Track the current target delivery date in state so if a customer leaves
  // their tab or installed Home Screen PWA open overnight, the component
  // immediately detects that rawTodayOrder.for_date is from yesterday,
  // drops the stale "Your order has been received!" screen, and refetches.
  const [currentDeliveryISO, setCurrentDeliveryISO] = useState(() => tomorrowISO());

  // Only treat todayOrder as active if its for_date matches the current
  // delivery date AND it has > 0 items (never lock the screen on a leftover
  // order from yesterday or an empty 0-item glitch order).
  const todayOrder =
    rawTodayOrder &&
    rawTodayOrder.for_date === currentDeliveryISO &&
    (rawTodayOrder.total_items ?? 0) > 0
      ? rawTodayOrder
      : null;

  // Save this customer's slug so the homepage can redirect them back here
  useEffect(() => {
    try {
      localStorage.setItem("pb-customer-slug", slug);
    } catch {}
  }, [slug]);

  const isKotaJoe = customer.name.trim().toLowerCase().startsWith("kota joe");
  const canSeeRioMed = useMemo(() => isRioMedCustomer(customer.name), [customer.name]);
  const regulars = useMemo(
    () =>
      regularsAll.filter((r) => {
        if (!isKotaJoe && isKotaOnlyProduct(r.product?.name)) return false;
        if (!canSeeRioMed && isRioMedOnlyProduct(r.product?.name)) return false;
        return true;
      }),
    [regularsAll, isKotaJoe, canSeeRioMed],
  );

  const [qty, setQty] = useState<Record<LineKey, number>>({});
  const [showMore, setShowMore] = useState(false);
  const [productSearch, setProductSearch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [showChangeForm, setShowChangeForm] = useState(false);
  const [mode, setMode] = useState<Mode>("default");

  // Message popup — the first time in a fresh order, pressing Submit opens
  // this modal. If the customer taps "Skip", we remember that for the rest
  // of this order session and skip straight to submitting next time.
  const [showMessageModal, setShowMessageModal] = useState(false);
  const [message, setMessage] = useState("");
  const [messageModalSkipped, setMessageModalSkipped] = useState(false);
  // Sender name — persisted across the session so they only type it once
  const [senderName, setSenderName] = useState("");
  // Review screen — shown after name/comment, before anything is sent.
  const [showReview, setShowReview] = useState(false);
  const [reviewComment, setReviewComment] = useState("");

  // Keep a ref of whether the user is currently in the submit modal or
  // mid-submission so mobile keyboard focus events don't trigger a background
  // query invalidation right as they tap "Send".
  const busySubmittingRef = useRef(false);
  useEffect(() => {
    busySubmittingRef.current = showMessageModal || showReview || submitting;
  }, [showMessageModal, showReview, submitting]);

  useEffect(() => {
    function refreshPageData() {
      const latestISO = tomorrowISO();
      let dateChanged = false;
      setCurrentDeliveryISO((prev) => {
        if (prev !== latestISO) {
          dateChanged = true;
          return latestISO;
        }
        return prev;
      });
      if (!dateChanged && busySubmittingRef.current) return;
      void qc.invalidateQueries({ queryKey: ["customer-page", slug] });
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        refreshPageData();
      }
    }

    window.addEventListener("focus", refreshPageData);
    window.addEventListener("pageshow", refreshPageData);
    document.addEventListener("visibilitychange", onVisibilityChange);

    // Also check every 60s in case the tab stays open across midnight
    const interval = setInterval(() => {
      const latestISO = tomorrowISO();
      setCurrentDeliveryISO((prev) => {
        if (prev !== latestISO) {
          void qc.invalidateQueries({ queryKey: ["customer-page", slug] });
          return latestISO;
        }
        return prev;
      });
    }, 60_000);

    return () => {
      window.removeEventListener("focus", refreshPageData);
      window.removeEventListener("pageshow", refreshPageData);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearInterval(interval);
    };
  }, [qc, slug]);

  const { data: allProducts } = useSuspenseQuery(allProductsQuery);

  // --- "Orders closing soon" push reminders ---------------------------
  const [remindersEnabled, setRemindersEnabled] = useState(false);
  const [remindersBusy, setRemindersBusy] = useState(false);
  const audioCtxRef = useRef<AudioContext | null>(null);

  // Same autoplay-unlock pattern as the admin alert: browsers block audio
  // (siren tone + speech) until the user has interacted with the page.
  useEffect(() => {
    function prime() {
      primeAlertAudio(audioCtxRef);
    }
    prime();
    if ("speechSynthesis" in window) window.speechSynthesis.addEventListener("voiceschanged", prime);
    document.addEventListener("click", prime);
    return () => {
      if ("speechSynthesis" in window) window.speechSynthesis.removeEventListener("voiceschanged", prime);
      document.removeEventListener("click", prime);
    };
  }, []);

  // Reflect whatever this browser is actually subscribed to (survives
  // refresh — pushManager.getSubscription() is the source of truth).
  useEffect(() => {
    if (!pushSupported()) return;
    getExistingSubscription().then((sub) => setRemindersEnabled(!!sub));
  }, []);

  // On-screen popup shown alongside the siren + voice alert (Order now /
  // Snooze / Cancel). null = not currently showing.
  const [closingAlert, setClosingAlert] = useState<{ title: string; body: string } | null>(null);
  const snoozeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Kept in a ref (not state) so the message-listener effect below always
  // sees the latest value without needing to re-subscribe on every change.
  const alreadyOrderedRef = useRef(false);
  useEffect(() => {
    alreadyOrderedRef.current = !!todayOrder;
  }, [todayOrder]);

  function fireClosingAlert(payload: { title?: string; body?: string }) {
    // Already ordered — the reminder shouldn't have been sent in the first
    // place (the server filters this out too), but double-check here as
    // well in case this device's push arrived just before an order that
    // was placed on a different device, or during a snooze window.
    if (alreadyOrderedRef.current) return;
    setClosingAlert({
      title: payload.title || "Orders closing soon",
      body: payload.body || "Get your order in before the cutoff.",
    });
    shoutAlert("ORDERS CLOSING", audioCtxRef.current);
  }

  function clearSnoozeTimer() {
    if (snoozeTimerRef.current) {
      clearTimeout(snoozeTimerRef.current);
      snoozeTimerRef.current = null;
    }
  }

  function handleOrderNow() {
    stopAlert();
    clearSnoozeTimer();
    setClosingAlert(null);
    // Already on this customer's order form — just scroll them to it.
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleSnooze() {
    stopAlert();
    setClosingAlert(null);
    clearSnoozeTimer();
    snoozeTimerRef.current = setTimeout(() => {
      fireClosingAlert({ title: "Still open — orders closing soon", body: "Snooze's up! Orders close at 7:00 PM." });
    }, SNOOZE_MS);
  }

  function handleCancelAlert() {
    stopAlert();
    clearSnoozeTimer();
    setClosingAlert(null);
  }

  useEffect(() => clearSnoozeTimer, []);

  // If a tab is open (foreground or background), the service worker wakes
  // it with this message instead of only showing a system notification —
  // that's what lets us play the *real* siren + shouted voice here rather
  // than just the OS's generic notification sound.
  useEffect(() => {
    if (!pushSupported()) return;
    function onMessage(event: MessageEvent) {
      if (event.data?.type === "ORDERS_CLOSING_ALERT") {
        fireClosingAlert(event.data.payload ?? {});
      }
    }
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  // Shared by both the manual button and the auto-popup nudge below.
  async function enableReminders(): Promise<boolean> {
    try {
      const sub = await subscribeToPush();
      if (!sub) return false;
      await subscribeToOrderReminders({ data: { slug, ...subscriptionToKeys(sub) } });
      setRemindersEnabled(true);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't enable reminders.");
      return false;
    }
  }

  async function toggleReminders() {
    if (remindersBusy) return;
    setRemindersBusy(true);
    try {
      if (remindersEnabled) {
        const sub = await getExistingSubscription();
        if (sub) {
          await unsubscribeFromOrderReminders({ data: { endpoint: sub.endpoint } });
          await sub.unsubscribe();
        }
        setRemindersEnabled(false);
      } else {
        const ok = await enableReminders();
        if (!ok) setError("Couldn't enable reminders — check that notifications are allowed for this site.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't update reminders.");
    } finally {
      setRemindersBusy(false);
    }
  }

  // Delivery-day restriction check for this customer.
  const orderSchedule = useMemo(() => getOrderSchedule(customer.name), [customer.name]);
  const todayDow = new Date().getDay();
  const orderingBlocked = !!orderSchedule && !orderSchedule.days.includes(todayDow);

  const regularProductIds = useMemo(
    () => new Set(regulars.map((r) => r.product?.id).filter(Boolean) as string[]),
    [regulars],
  );

  const regularSheetRows = useMemo(
    () => new Set(regulars.map((r) => r.sheet_row)),
    [regulars],
  );

  function buildPrefillFromTodayOrder(): Record<LineKey, number> {
    const next: Record<LineKey, number> = {};
    for (const item of todayOrder?.items ?? []) {
      if (item.product_id) {
        next[`p:${item.product_id}`] = item.quantity;
      } else {
        const matchedRegular = regulars.find(
          (r) =>
            (item.sheet_row && r.sheet_row === item.sheet_row) ||
            (r.product?.name &&
              r.product.name.trim().toLowerCase() === item.product_name.trim().toLowerCase()),
        );
        if (matchedRegular) {
          next[lineKeyForRegular(matchedRegular)] = item.quantity;
        }
      }
    }
    return next;
  }

  const extraProducts = useMemo(() => {
    if (!showMore || !allProducts) return [];
    const s = productSearch.trim().toLowerCase();
    return allProducts.filter((p) => {
      if (regularProductIds.has(p.id)) return false;
      if (!isKotaJoe && isKotaOnlyProduct(p.name)) return false;
      if (!canSeeRioMed && isRioMedOnlyProduct(p.name)) return false;
      if (!s) return true;
      return p.name.toLowerCase().includes(s);
    });
  }, [allProducts, regularProductIds, productSearch, showMore, isKotaJoe, canSeeRioMed]);

  function buildItems() {
    const items: Array<{ sheetRow: number; productName: string; productId: string | null; quantity: number }> = [];
    const includedKeys = new Set<string>();
    for (const r of regulars) {
      const k = lineKeyForRegular(r);
      const q = qty[k] ?? qty[`r:${r.sheet_row}`] ?? 0;
      if (q > 0) {
        includedKeys.add(k);
        includedKeys.add(`r:${r.sheet_row}`);
        items.push({
          sheetRow: r.sheet_row,
          productName: r.product?.name ?? "",
          productId: r.product?.id ?? null,
          quantity: q,
        });
      }
    }
    for (const [k, v] of Object.entries(qty)) {
      if (v <= 0 || includedKeys.has(k)) continue;
      if (k.startsWith("p:") || k.startsWith("x:")) {
        const pid = k.slice(2);
        const p = allProducts?.find((x) => x.id === pid);
        if (!p) continue;
        items.push({ sheetRow: 0, productName: p.name, productId: p.id, quantity: v });
      }
    }
    return items;
  }

  const builtItems = useMemo(
    () => buildItems(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [qty, regulars, allProducts],
  );

  const totalItems = useMemo(
    () => builtItems.reduce((a, b) => a + b.quantity, 0),
    [builtItems],
  );

  // Distinct product lines with qty > 0 — this is what counts against the limit,
  // not the total quantity. Ordering 50 of one product still uses just 1 slot.
  const usedProductCount = builtItems.length;
  const remainingProductSlots = PRODUCT_LIMIT - usedProductCount;
  const atProductLimit = usedProductCount >= PRODUCT_LIMIT;

  const limitPillClass = atProductLimit
    ? "bg-red-100 text-red-700"
    : remainingProductSlots <= 5
      ? "bg-amber-100 text-amber-800"
      : "bg-[var(--accent)]/10 text-[var(--accent)]";

  const adjust = (k: LineKey, delta: number) =>
    setQty((s) => {
      const current = s[k] || 0;
      // Block adding a NEW product line once the limit is reached.
      if (delta > 0 && current === 0) {
        const usedNow = Object.values(s).filter((v) => v > 0).length;
        if (usedNow >= PRODUCT_LIMIT) return s;
      }
      return { ...s, [k]: Math.max(0, current + delta) };
    });

  const setN = (k: LineKey, n: number) =>
    setQty((s) => {
      const current = s[k] || 0;
      const newVal = Math.max(0, n || 0);
      // Block turning a zero-qty row into a new product line once at the limit.
      if (current === 0 && newVal > 0) {
        const usedNow = Object.values(s).filter((v) => v > 0).length;
        if (usedNow >= PRODUCT_LIMIT) return s;
      }
      return { ...s, [k]: newVal };
    });

  async function handleSubmit(msg: string) {
    setSubmitting(true); setError(null);
    try {
      const items = buildItems();
      const itemsTotal = items.reduce((a, b) => a + b.quantity, 0);
      if (items.length === 0 || itemsTotal <= 0) {
        setError("Please enter a quantity for at least 1 product before submitting your order.");
        setSubmitting(false);
        return;
      }
      if (items.length > PRODUCT_LIMIT) {
        setError(`You can only order up to ${PRODUCT_LIMIT} different products at once. Please remove some items and try again.`);
        setSubmitting(false);
        return;
      }
      // Build the full message: "Name: comment" or just "Name" if no comment
      const fullMessage = msg.trim()
        ? `${senderName.trim()}: ${msg.trim()}`
        : senderName.trim();

      if (mode === "addon") {
        await addOnToOrder({ data: { slug, forDate: tomorrowISO(), items, message: fullMessage } });
      } else if (showChangeForm) {
        await changeOrder({ data: { slug, forDate: tomorrowISO(), items, message: fullMessage } });
      } else {
        await submitOrder({ data: { slug, forDate: tomorrowISO(), items, message: fullMessage } });
      }
      setQty({});
      setMessage("");
      setMode("default");
      setShowChangeForm(false);
      setMessageModalSkipped(false);
      await qc.invalidateQueries({ queryKey: ["customer-page", slug] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  // After the name/comment step the customer sees their order and chooses:
  // Confirm (really sends), Fix (back to editing) or Cancel (discard draft).
  function handleSendMessage() {
    setShowMessageModal(false);
    setReviewComment(message);
    setShowReview(true);
  }

  function handleSkipMessage() {
    // Skip only skips the comment — name was already validated in the modal
    setShowMessageModal(false);
    setMessageModalSkipped(true);
    setReviewComment("");
    setShowReview(true);
  }

  function handleConfirmReview() {
    setShowReview(false);
    void handleSubmit(reviewComment);
  }

  function handleFixReview() {
    // Back to the quantities. The name/comment step will show again on the
    // next Submit, with their name and comment still filled in.
    setShowReview(false);
    setMessageModalSkipped(false);
  }

  function handleCancelReview() {
    // Nothing has been sent yet, so cancelling simply discards the draft.
    setShowReview(false);
    setQty({});
    setMessage("");
    setReviewComment("");
    setMessageModalSkipped(false);
    setMode("default");
    setShowChangeForm(false);
    setError(null);
  }

  // Pressing "Submit Order" — if the customer already skipped the message
  // prompt once this order (and already gave their name), go straight
  // through. Otherwise show the modal.
  function handleSubmitClick() {
    const items = buildItems();
    const itemsTotal = items.reduce((a, b) => a + b.quantity, 0);
    if (items.length === 0 || itemsTotal <= 0) {
      setError("Please enter a quantity for at least 1 product before submitting your order.");
      return;
    }
    setError(null);
    if (messageModalSkipped && senderName.trim()) {
      setReviewComment(message);
      setShowReview(true);
    } else {
      setShowMessageModal(true);
    }
  }

  // ===== Delivery-day blocked screen =====
  // Takes priority over everything else (received-today, add-on, change
  // order) — this customer's delivery agreement simply doesn't allow
  // ordering today, regardless of what else is going on with their order.
  if (orderingBlocked && orderSchedule) {
    const nextDay = nextAllowedOrderDay(orderSchedule.days, todayDow);
    return (
      <div className="min-h-screen bg-[#fdf8f1] flex items-center justify-center p-6">
        <div className="bg-white rounded-3xl shadow-lg border border-[#e2e8f0] p-8 max-w-md w-full text-center">
          <div className="w-16 h-16 rounded-full bg-amber-100 flex items-center justify-center mx-auto mb-4">
            <svg className="w-8 h-8 text-amber-600" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold mb-2">Orders aren't open today</h1>
          <p className="text-[#475569] mb-1">
            <strong>{customer.name}</strong> delivers on <strong>{orderSchedule.deliveryDays}</strong>.
          </p>
          <p className="text-[#475569] mb-4">
            Please wait until <strong>{nextDay}</strong> to place your order.
          </p>
          <div className="flex flex-col gap-2 mt-2">
            <button
              onClick={() => setShowHistory(true)}
              className="border border-[#e2e8f0] hover:bg-[#fdf8f1] font-semibold py-3 rounded-xl"
            >
              History
            </button>
          </div>
        </div>
        {showHistory && <HistoryModal history={history} onClose={() => setShowHistory(false)} />}
      </div>
    );
  }

  // ===== Received-today screen =====
  if (todayOrder && mode === "default" && !showChangeForm) {
    return (
      <div className="min-h-screen bg-[#fdf8f1] flex items-center justify-center p-6">
        <div className="bg-white rounded-3xl shadow-lg border border-[#e2e8f0] p-8 max-w-md w-full text-center">
          <div className="w-16 h-16 rounded-full bg-green-100 flex items-center justify-center mx-auto mb-4">
            <svg className="w-8 h-8 text-green-600" fill="none" stroke="currentColor" strokeWidth="3" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold mb-2">Your order has been received!</h1>
          <h3 className="text-sm font-semibold text-[#64748b] mb-2">New orders can only be submitted tomorrow</h3>
          <p className="text-[#475569] mb-2">
            <strong>{customer.name}</strong> — {todayOrder.total_items} items for {tomorrowLabel()}.
          </p>
          <div className="flex flex-col gap-2 mt-2">
            <button
              onClick={() => { setMode("addon"); setQty({}); }}
              className="bg-[var(--accent)] hover:bg-[var(--accent-dark)] text-white font-bold py-3 rounded-xl"
            >
              + Add onto Prev Order
            </button>
            {/* {hasPriorOrders && (
              <button
                onClick={() => {
                  const prefill = buildPrefillFromTodayOrder();
                  setShowChangeForm(true);
                  setQty(prefill);
                  if (Object.keys(prefill).some((k) => k.startsWith("x:"))) setShowMore(true);
                }}
                className="border-2 border-[var(--accent)] text-[var(--accent)] font-bold py-3 rounded-xl hover:bg-[var(--accent)]/5"
                title="Overwrite today's quantities in column C"
              >
                Change Order
              </button>
            )} */}
            <button
              onClick={() => setShowHistory(true)}
              className="border border-[#e2e8f0] hover:bg-[#fdf8f1] font-semibold py-3 rounded-xl"
            >
              History
            </button>
            <button
              onClick={() => {
                setCurrentDeliveryISO(tomorrowISO());
                void qc.invalidateQueries({ queryKey: ["customer-page", slug] });
              }}
              className="text-xs text-[#64748b] hover:text-[#0f172a] underline pt-1"
            >
              ↻ Refresh page
            </button>
          </div>
        </div>
        {showHistory && <HistoryModal history={history} onClose={() => setShowHistory(false)} />}
        {submitting && <SubmittingOverlay mode={mode} showChangeForm={showChangeForm} />}
      </div>
    );
  }

  // ===== Order form (default or add-on) =====
  return (
    <div className="min-h-screen bg-[#fdf8f1] pb-40" style={{ "--accent": "#15803d", "--accent-dark": "#166534" } as React.CSSProperties}>
      <header className="bg-white border-b border-[#e2e8f0] sticky top-0 z-10" style={{ borderTop: "4px solid var(--accent)" }}>
        <div className="max-w-xl mx-auto px-5 py-4 flex items-center gap-3">
          <div className="w-9 h-9 rounded-full bg-gradient-to-br from-[#c8362b] to-[#8b1e1e] flex items-center justify-center text-white font-bold text-sm shadow-sm">P</div>
          <div className="flex-1 min-w-0">
            <p className="text-[10px] uppercase tracking-widest text-[#64748b] font-semibold">Portugal Bakery</p>
            <h1 className="font-bold leading-tight truncate">{customer.name}</h1>
          </div>
          {(mode === "addon" || showChangeForm) && (
            <button
              onClick={() => { setMode("default"); setShowChangeForm(false); }}
              className="px-3 py-1.5 rounded-lg border-2 border-[#c8362b] text-[#c8362b] text-xs font-bold hover:bg-[#c8362b] hover:text-white transition shrink-0"
            >
              Cancel
            </button>
          )}
        </div>
      </header>

      <div className="max-w-xl mx-auto px-5 pt-6">
        <div className="inline-flex items-center gap-2 bg-[var(--accent)]/10 text-[var(--accent)] px-3 py-1 rounded-full text-xs font-semibold mb-3">
          {mode === "addon" ? "ADD-ON ORDER" : showChangeForm ? "CHANGE ORDER" : "ORDER FOR TOMORROW"}
        </div>
        <h2 className="text-2xl font-bold mb-1">{tomorrowLabel()}</h2>
        <p className="text-sm text-[#64748b] mb-3">
          {mode === "addon"
            ? "Add extra quantities on top of today's order."
            : showChangeForm
              ? "Update your quantities. This will overwrite today's order."
              : "Set quantities and submit. Orders are placed the day before."}
        </p>
        <div className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold mb-3 ${limitPillClass}`}>
          {usedProductCount} of {PRODUCT_LIMIT} products used
          {atProductLimit ? " · Limit reached" : ` · ${remainingProductSlots} left`}
        </div>

        {pushSupported() && (
          <button
            onClick={toggleReminders}
            disabled={remindersBusy}
            className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold mb-3 border-2 transition disabled:opacity-60 ${
              remindersEnabled
                ? "bg-[var(--accent)]/10 border-[var(--accent)] text-[var(--accent)]"
                : "bg-white border-[#e2e8f0] text-[#64748b]"
            }`}
            title={
              remindersEnabled
                ? "You'll get an alert at 6:00, 6:30 and 6:45 PM that orders close at 7:00 PM — tap to turn off"
                : "Get an alert at 6:00, 6:30 and 6:45 PM that orders close at 7:00 PM"
            }
          >
            {remindersEnabled ? "🔔 Closing reminders ON" : "🔕 Get closing-time reminders"}
          </button>
        )}
      </div>

      <div className="max-w-xl mx-auto px-5 space-y-2.5">
        {regulars.map((r) => {
          const k: LineKey = lineKeyForRegular(r);
          const product = r.product;
          const rowQty = qty[k] ?? qty[`r:${r.sheet_row}`] ?? 0;
          const locked = atProductLimit && rowQty === 0;
          return (
            <div
              key={r.id}
              className={`bg-white rounded-2xl border border-[#e2e8f0] p-3 flex items-center gap-3 shadow-sm transition-opacity ${locked ? "opacity-50" : ""}`}
            >
              <div className="flex-1 min-w-0">
                <div className="font-semibold leading-tight text-sm">{product?.name ?? "—"}</div>
              </div>
              <QtyControl value={rowQty} onAdjust={(d) => adjust(k, d)} onSet={(n) => setN(k, n)} locked={locked} />
            </div>
          );
        })}
      </div>

      <div className="max-w-xl mx-auto px-5 mt-6">
        {!showMore ? (
          <button
            onClick={() => setShowMore(true)}
            className="w-full py-3 rounded-xl border-2 border-dashed border-[var(--accent)]/40 text-[var(--accent)] font-semibold hover:bg-[var(--accent)]/5"
          >
            + Show more products
          </button>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-bold">All products</h3>
              <button
                onClick={() => setShowMore(false)}
                className="px-3 py-1.5 rounded-lg border-2 border-[var(--accent)] text-[var(--accent)] text-xs font-bold hover:bg-[var(--accent)] hover:text-white transition shrink-0"
              >
                Hide
              </button>
            </div>
            <input
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
              placeholder="Search products…"
              className="w-full bg-white border border-[#e2e8f0] rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-[var(--accent)]"
            />
            <p className="text-[11px] text-[#64748b]">
              Showing {extraProducts.length} extra products. New products get inserted into your sheet automatically.
            </p>
            <div className="space-y-2">
              {extraProducts.map((p) => {
                const k: LineKey = `p:${p.id}`;
                const rowQty = qty[k] ?? qty[`x:${p.id}`] ?? 0;
                const locked = atProductLimit && rowQty === 0;
                return (
                  <div
                    key={p.id}
                    className={`bg-white rounded-2xl border border-[#e2e8f0] p-3 flex items-center gap-3 shadow-sm transition-opacity ${locked ? "opacity-50" : ""}`}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-sm truncate">{p.name}</div>
                    </div>
                    <QtyControl value={rowQty} onAdjust={(d) => adjust(k, d)} onSet={(n) => setN(k, n)} locked={locked} />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Sticky bottom bar */}
      <div className="fixed bottom-0 left-0 right-0 bg-white border-t border-[#e2e8f0] p-4 shadow-[0_-4px_20px_rgba(0,0,0,0.05)]">
        <div className="max-w-xl mx-auto">
          <div className="flex items-center gap-2 mb-2">
            <div className="flex-1">
              <div className="text-xs text-[#64748b]">Products</div>
              <div className={`font-bold text-lg ${atProductLimit ? "text-red-600" : remainingProductSlots <= 5 ? "text-amber-600" : ""}`}>
                {usedProductCount} / {PRODUCT_LIMIT}
              </div>
            </div>
            <button
              onClick={() => setShowHistory(true)}
              className="px-3 py-2 rounded-xl border border-[#e2e8f0] text-sm font-semibold"
            >
              History
            </button>
          </div>
          <div className="flex gap-2">
            <button
              onClick={handleSubmitClick}
              disabled={submitting || totalItems === 0 || usedProductCount > PRODUCT_LIMIT}
              className="flex-1 bg-[var(--accent)] hover:bg-[var(--accent-dark)] disabled:bg-[#e2e8f0] disabled:text-[#64748b] text-white font-bold py-3 rounded-xl transition"
            >
              {submitting
                ? "Sending…"
                : mode === "addon"
                  ? "Submit Add-On"
                  : showChangeForm
                    ? "Save Changes"
                    : "Submit Order"}
            </button>
          </div>
          {error && <div className="mt-2 text-xs text-red-700">{error}</div>}
        </div>
      </div>

      {showHistory && <HistoryModal history={history} onClose={() => setShowHistory(false)} />}
      {showMessageModal && (
        <MessageModal
          value={message}
          onChange={setMessage}
          senderName={senderName}
          onSenderNameChange={setSenderName}
          onSkip={handleSkipMessage}
          onSend={handleSendMessage}
          sending={submitting}
        />
      )}
      {showReview && (
        <ReviewOrderModal
          items={builtItems.map((i) => ({ name: i.productName || "Item", quantity: i.quantity }))}
          senderName={senderName.trim()}
          comment={reviewComment.trim()}
          customerName={customer.name}
          deliveryLabel={dateLabel(currentDeliveryISO)}
          kind={mode === "addon" ? "addon" : showChangeForm ? "change" : "new"}
          onConfirm={handleConfirmReview}
          onFix={handleFixReview}
          onCancel={handleCancelReview}
        />
      )}
      {submitting && <SubmittingOverlay mode={mode} showChangeForm={showChangeForm} />}
      {closingAlert && (
        <OrdersClosingAlertModal
          title={closingAlert.title}
          body={closingAlert.body}
          onOrderNow={handleOrderNow}
          onSnooze={handleSnooze}
          onCancel={handleCancelAlert}
        />
      )}
      <NotificationsPrompt alreadyEnabled={remindersEnabled} onEnable={enableReminders} />
    </div>
  );
}

function orderTypeTag(type?: string | null) {
  switch (type) {
    case "changed":
      return { label: "Changed Order", className: "bg-amber-100 text-amber-800" };
    case "added":
      return { label: "Added Order", className: "bg-blue-100 text-blue-800" };
    case "late":
      return { label: "Late Order", className: "bg-red-100 text-red-800" };
    default:
      return { label: "New Order", className: "bg-green-100 text-green-800" };
  }
}

function parseOrderMessage(raw?: string | null): { senderName: string; comment: string } {
  const text = (raw ?? "").trim();
  if (!text) return { senderName: "", comment: "" };
  const idx = text.indexOf(":");
  if (idx === -1) return { senderName: text, comment: "" };
  return {
    senderName: text.slice(0, idx).trim(),
    comment: text.slice(idx + 1).trim(),
  };
}

function HistoryModal({
  history,
  onClose,
}: {
  history: Array<{
    id: string;
    for_date: string;
    total_items: number;
    created_at: string;
    order_type?: string | null;
    message?: string | null;
    items: Array<{ product_name: string; quantity: number }>;
  }>;
  onClose: () => void;
}) {
  const groups = useMemo(() => {
    const m = new Map<string, typeof history>();
    for (const h of history) {
      const key = new Date(h.created_at).toISOString().slice(0, 10);
      const arr = m.get(key) ?? [];
      arr.push(h);
      m.set(key, arr);
    }
    return Array.from(m.entries()).sort(([a], [b]) => b.localeCompare(a));
  }, [history]);

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white rounded-2xl max-w-md w-full max-h-[85vh] overflow-auto shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-[#e2e8f0] sticky top-0 bg-white">
          <h3 className="font-bold">Order history (last 3 months)</h3>
          <button onClick={onClose} className="text-2xl leading-none text-[#64748b]">×</button>
        </div>
        <div className="p-4 space-y-5">
          {groups.length === 0 && (
            <p className="text-sm text-[#64748b] text-center">No orders in the last 3 months.</p>
          )}
          {groups.map(([day, subs]) => (
            <div key={day}>
              <h4 className="font-bold text-sm text-[#0f172a] mb-2">{dateLabel(day)}</h4>
              <div className="space-y-3">
                {subs.map((s) => {
                  const tag = orderTypeTag(s.order_type);
                  const { senderName, comment } = parseOrderMessage(s.message);
                  return (
                    <div key={s.id} className="border border-[#e2e8f0] rounded-xl p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <div className="text-xs text-[#64748b]">
                          For {s.for_date} · {s.total_items} items · {new Date(s.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </div>
                        <span className={`text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full ${tag.className}`}>
                          {tag.label}
                        </span>
                      </div>
                      {(senderName || comment) && (
                        <div className="bg-[#fdf8f1] border border-[#e2e8f0] rounded-lg px-2.5 py-1.5 text-xs space-y-0.5">
                          {senderName && (
                            <div className="text-[#0f172a]">
                              <span className="font-semibold text-[#64748b]">Placed by:</span>{" "}
                              <span className="font-bold">{senderName}</span>
                            </div>
                          )}
                          {comment && (
                            <div className="text-[#0f172a]">
                              <span className="font-semibold text-[#64748b]">Comment:</span>{" "}
                              <span className="font-semibold text-[var(--accent)]">{comment}</span>
                            </div>
                          )}
                        </div>
                      )}
                      <ul className="text-sm space-y-1">
                        {s.items.map((it, i) => (
                          <li key={i} className="flex justify-between">
                            <span>{it.product_name}</span>
                            <span className="font-semibold">{it.quantity}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MessageModal — compulsory name + optional comment, Tab key blocked
// ---------------------------------------------------------------------------
function MessageModal({
  value,
  onChange,
  senderName,
  onSenderNameChange,
  onSkip,
  onSend,
  sending,
}: {
  value: string;
  onChange: (v: string) => void;
  senderName: string;
  onSenderNameChange: (v: string) => void;
  onSkip: () => void;
  onSend: () => void;
  sending: boolean;
}) {
  const nameEmpty = senderName.trim() === "";

  // Comment must always be a single line — block Tab (no indenting) and
  // Enter (no newlines), and strip any \n/\t that sneak in via paste.
  function handleCommentKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Tab" || e.key === "Enter") {
      e.preventDefault();
    }
  }

  function handleCommentChange(e: React.ChangeEvent<HTMLInputElement>) {
    onChange(e.target.value.replace(/[\r\n\t]+/g, " "));
  }

  return (
    // No onClick on backdrop — must explicitly choose Skip or Send
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full shadow-xl p-5">
        <h3 className="font-bold text-lg mb-1">Almost there!</h3>
        <p className="text-sm text-[#64748b] mb-4">
          Please enter your name — it helps us know who placed the order.
        </p>

        {/* Compulsory name field */}
        <label className="block mb-1">
          <span className="text-xs font-bold uppercase tracking-wide text-[#0f172a]">
            Your name <span className="text-[var(--accent)]">*</span>
          </span>
          <input
            autoFocus
            type="text"
            value={senderName}
            onChange={(e) => onSenderNameChange(e.target.value)}
            placeholder="e.g. John"
            className={`mt-1 w-full bg-[#fdf8f1] border rounded-xl px-4 py-3 text-sm focus:outline-none transition ${
              nameEmpty
                ? "border-[var(--accent)] focus:border-[var(--accent)]"
                : "border-[#e2e8f0] focus:border-[var(--accent)]"
            }`}
          />
          {nameEmpty && (
            <p className="text-xs text-[var(--accent)] mt-1">Name is required to send your order.</p>
          )}
        </label>

        {/* Optional comment — single line only, Tab and Enter blocked */}
        <label className="block mt-4 mb-1">
          <span className="text-xs font-bold uppercase tracking-wide text-[#0f172a]">
            Comment <span className="text-[#64748b] font-normal">(optional)</span>
          </span>
          <input
            type="text"
            value={value}
            onChange={handleCommentChange}
            onKeyDown={handleCommentKeyDown}
            placeholder="e.g. delivery time, special instructions…"
            className="mt-1 w-full bg-[#fdf8f1] border border-[#e2e8f0] rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-[var(--accent)]"
          />
        </label>

        <div className="flex gap-2 mt-4">
          <button
            onClick={onSkip}
            disabled={sending || nameEmpty}
            title={nameEmpty ? "Please enter your name first" : "Send without a comment"}
            className="flex-1 border border-[#e2e8f0] font-semibold py-3 rounded-xl hover:bg-[#fdf8f1] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Skip comment
          </button>
          <button
            onClick={onSend}
            disabled={sending || nameEmpty}
            title={nameEmpty ? "Please enter your name first" : "Send order"}
            className="flex-1 bg-[var(--accent)] hover:bg-[var(--accent-dark)] disabled:bg-[#e2e8f0] disabled:text-[#64748b] text-white font-bold py-3 rounded-xl disabled:cursor-not-allowed"
          >
            {sending ? "Sending…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ReviewOrderModal — the customer sees exactly what they are about to send and
// can Confirm, Fix (go back and edit) or Cancel (discard). Nothing is saved
// until Confirm is pressed.
// ---------------------------------------------------------------------------
function ReviewOrderModal({
  items,
  senderName,
  comment,
  customerName,
  deliveryLabel,
  kind,
  onConfirm,
  onFix,
  onCancel,
}: {
  items: Array<{ name: string; quantity: number }>;
  senderName: string;
  comment: string;
  customerName: string;
  deliveryLabel: string;
  kind: "new" | "addon" | "change";
  onConfirm: () => void;
  onFix: () => void;
  onCancel: () => void;
}) {
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const total = items.reduce((a, b) => a + b.quantity, 0);
  const title =
    kind === "addon" ? "Review your add-on" : kind === "change" ? "Review your changes" : "Review your order";
  const confirmLabel =
    kind === "addon" ? "Confirm add-on" : kind === "change" ? "Confirm changes" : "Confirm order";

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full shadow-xl flex flex-col max-h-[90vh]">
        <div className="p-5 pb-3 border-b border-[#e2e8f0]">
          <h3 className="font-bold text-lg">{title}</h3>
          <p className="text-sm text-[#64748b]">
            Please check everything below. Your order is <strong>not sent</strong> until you confirm.
          </p>
        </div>

        <div className="px-5 py-3 overflow-y-auto flex-1">
          <div className="text-xs text-[#475569] mb-3 space-y-0.5">
            <div>
              <span className="font-bold text-[#0f172a]">Customer:</span> {customerName}
            </div>
            <div>
              <span className="font-bold text-[#0f172a]">Name:</span> {senderName}
            </div>
            <div>
              <span className="font-bold text-[#0f172a]">Delivery:</span> {deliveryLabel}
            </div>
            {comment && (
              <div>
                <span className="font-bold text-[#0f172a]">Comment:</span> {comment}
              </div>
            )}
          </div>

          <ul className="divide-y divide-[#f0e6d4] border border-[#e2e8f0] rounded-xl overflow-hidden">
            {items.map((i, idx) => (
              <li key={idx} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="text-[#0f172a]">{i.name}</span>
                <span className="font-bold text-[var(--accent)] whitespace-nowrap">× {i.quantity}</span>
              </li>
            ))}
          </ul>
          <div className="flex justify-between text-sm font-bold mt-3 px-1">
            <span>
              {items.length} product{items.length === 1 ? "" : "s"}
            </span>
            <span>Total: {total}</span>
          </div>
        </div>

        <div className="p-5 pt-3 border-t border-[#e2e8f0]">
          {confirmingCancel ? (
            <div>
              <p className="text-sm font-semibold text-[#0f172a] mb-2 text-center">
                Cancel this order? Nothing will be sent and your quantities will be cleared.
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => setConfirmingCancel(false)}
                  className="flex-1 border border-[#e2e8f0] font-semibold py-3 rounded-xl hover:bg-[#fdf8f1]"
                >
                  No, go back
                </button>
                <button
                  onClick={onCancel}
                  className="flex-1 bg-[#1e293b] text-white font-bold py-3 rounded-xl"
                >
                  Yes, cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <button
                onClick={onConfirm}
                className="w-full bg-[var(--accent)] hover:bg-[var(--accent-dark)] text-white font-bold py-3 rounded-xl"
              >
                ✓ {confirmLabel}
              </button>
              <div className="flex gap-2">
                <button
                  onClick={onFix}
                  className="flex-1 border border-[var(--accent)] text-[var(--accent)] font-semibold py-2.5 rounded-xl hover:bg-[#fdf8f1]"
                >
                  ✏️ Fix order
                </button>
                <button
                  onClick={() => setConfirmingCancel(true)}
                  className="flex-1 border border-[#e2e8f0] text-[#475569] font-semibold py-2.5 rounded-xl hover:bg-[#fdf8f1]"
                >
                  ✕ Cancel order
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SubmittingOverlay({ mode, showChangeForm }: { mode: Mode; showChangeForm: boolean }) {
  const label = mode === "addon" ? "Adding to your order" : showChangeForm ? "Saving changes" : "Sending your order";
  return (
    <div className="fixed inset-0 z-[60] bg-black/40 flex items-center justify-center p-6">
      <div className="bg-white rounded-3xl shadow-xl px-8 py-7 flex flex-col items-center gap-4 max-w-xs w-full text-center">
        <svg
          className="animate-spin w-9 h-9 text-[var(--accent)]"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-90" fill="currentColor" d="M12 2a10 10 0 0 1 10 10h-4a6 6 0 0 0-6-6V2z" />
        </svg>
        <div>
          <p className="font-bold text-[#0f172a]">{label}…</p>
          <p className="text-xs text-[#64748b] mt-1">Just a moment, please don't close this page.</p>
        </div>
      </div>
    </div>
  );
}

function QtyControl({
  value,
  onAdjust,
  onSet,
  locked,
}: {
  value: number;
  onAdjust: (d: number) => void;
  onSet: (n: number) => void;
  locked?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const display = focused && value === 0 ? "" : String(value);
  return (
    <div className="flex items-center gap-1.5">
      <button aria-label="−" onClick={() => onAdjust(-1)} className="w-9 h-9 rounded-full bg-[#fdf8f1] border border-[#e2e8f0] flex items-center justify-center text-lg font-bold active:scale-95">−</button>
      <input
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        value={display}
        readOnly={!!locked}
        onFocus={(e) => { setFocused(true); e.currentTarget.select(); }}
        onBlur={() => setFocused(false)}
        onChange={(e) => {
          if (locked) return;
          const raw = e.target.value.replace(/[^0-9]/g, "");
          onSet(raw === "" ? 0 : parseInt(raw, 10));
        }}
        className={`w-12 h-9 text-center font-bold border border-[#e2e8f0] rounded-lg bg-[#fdf8f1] focus:outline-none focus:border-[var(--accent)] ${locked ? "opacity-60 cursor-not-allowed" : ""}`}
      />
      <button
        aria-label="+"
        onClick={() => { if (!locked) onAdjust(1); }}
        disabled={!!locked}
        className={`w-9 h-9 rounded-full flex items-center justify-center text-lg font-bold ${locked ? "bg-[#e2e8f0] text-[#64748b] cursor-not-allowed" : "bg-[var(--accent)] text-white active:scale-95"}`}
      >
        +
      </button>
    </div>
  );
}
