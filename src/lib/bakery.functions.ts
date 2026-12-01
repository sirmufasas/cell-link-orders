import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { todayISOInBakeryTimezone, tomorrowISOInBakeryTimezone, bakeryMinutesNow } from "@/lib/sheets.server";

function slugify(s: string) {
  const base = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "x";
}

/**
 * Case-, whitespace-, and punctuation-insensitive customer key so minor
 * differences between sheets (e.g. "HOLY  FAMILY" vs "HOLY FAMILY",
 * "FOOD MANIA" vs "FOODMANIA", "MICHELLE CHURCH" vs "Michelle Church",
 * "CHIP World" vs "Chip World") always resolve to a single customer.
 */
function normCustomerKey(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function todayISO(): string {
  return todayISOInBakeryTimezone();
}

function tomorrowISO(): string {
  return tomorrowISOInBakeryTimezone();
}

const LATE_CUTOFF_HOUR = 19;
const LATE_CUTOFF_MINUTE = 0;

function isLateOrder(): boolean {
  const cutoff = LATE_CUTOFF_HOUR * 60 + LATE_CUTOFF_MINUTE;
  return bakeryMinutesNow() >= cutoff;
}

/**
 * Returns the id of a sheet group row, or null if the sheet-groups
 * migration hasn't been applied to the DB yet. Every code path that uses
 * the new tables/columns checks this and degrades to the old behavior when
 * it's null — so this code can be deployed before OR after the migration,
 * in either order, without breaking.
 */
async function groupIdBySlug(slug: string): Promise<string | null> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("sheet_groups")
      .select("id")
      .eq("slug", slug)
      .maybeSingle();
    if (error) return null;
    return data?.id ?? null;
  } catch {
    return null;
  }
}

const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
let lastAutoSyncAt = 0;
let autoSyncInFlight: Promise<void> | null = null;

async function maybeAutoSync(): Promise<void> {
  const now = Date.now();
  if (now - lastAutoSyncAt < AUTO_SYNC_INTERVAL_MS) return;

  if (autoSyncInFlight) {
    await autoSyncInFlight;
    return;
  }

  lastAutoSyncAt = now;
  const { getActiveSheetId } = await import("@/lib/sheets.server");
  autoSyncInFlight = runSheetSync(getActiveSheetId())
    .then(() => undefined)
    .catch((err) => {
      lastAutoSyncAt = 0;
      console.error("Auto-sync from sheet failed:", err);
    })
    .finally(() => {
      autoSyncInFlight = null;
    });

  await autoSyncInFlight;
}

// ============================== READS ==============================

export const listCustomers = createServerFn({ method: "GET" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { activeSheetGroupSlug } = await import("@/lib/sheets.server");
  const activeGroupId = await groupIdBySlug(activeSheetGroupSlug());

  const { data, error } = await supabaseAdmin
    .from("customers")
    .select("id, slug, name, driver, sort_order, assignments:customer_sheet_assignments(sheet_group_id, driver, sort_order)")
    .order("sort_order", { ascending: true });
  if (error) throw error;
  if (!activeGroupId) return data ?? [];

  // Show each customer's driver and sort_order FOR THE ACTIVE SHEET (drivers
  // and sort_order are per-sheet now; if a customer only exists on the other
  // sheet, fall back to that sheet's assignment so they stay in their natural
  // sheet position instead of floating to the top at sort_order=0).
  return (data ?? [])
    .map((c: any) => {
      const active = (c.assignments ?? []).find((a: any) => a.sheet_group_id === activeGroupId);
      const other = (c.assignments ?? []).find((a: any) => a.sheet_group_id !== activeGroupId);
      return {
        ...c,
        driver: active?.driver ?? other?.driver ?? c.driver,
        sort_order: active?.sort_order ?? other?.sort_order ?? (c.sort_order || 9999),
      };
    })
    .sort((a: any, b: any) => (a.sort_order ?? 9999) - (b.sort_order ?? 9999) || a.name.localeCompare(b.name));
});

export const listProducts = createServerFn({ method: "GET" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("products")
    .select("id, name, category, image_url, ingredients")
    .not("name", "ilike", "%insert products above%")
    .order("name", { ascending: true });
  if (error) throw error;
  return data ?? [];
});

export const getCustomerPage = createServerFn({ method: "GET" })
  .validator((d: { slug: string }) => z.object({ slug: z.string().min(1) }).parse(d))
  .handler(async ({ data }) => {
    await maybeAutoSync();

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: customer, error: cErr } = await supabaseAdmin
      .from("customers")
      .select("id, slug, name, driver")
      .eq("slug", data.slug)
      .maybeSingle();
    if (cErr) throw cErr;
    if (!customer) return null;

    // Scope the regulars to the sheet active for TOMORROW's delivery —
    // otherwise a customer would see products from BOTH sheets (with the
    // other sheet's row numbers) and order quantities could get written to
    // the wrong physical rows.
    // Also include any duplicate customer records whose name normalizes to
    // the same key (e.g. "HOLY  FAMILY" vs "HOLY FAMILY", "CHIP World" vs
    // "Chip World") so bookmarked links never show an empty product list.
    const { activeSheetGroupSlug } = await import("@/lib/sheets.server");
    const activeGroupId = await groupIdBySlug(activeSheetGroupSlug());
    const baseSlug = slugify(customer.name);
    const { data: siblingCustomers } = await supabaseAdmin
      .from("customers")
      .select("id, name")
      .ilike("slug", `${baseSlug}%`);
    const customerIds = Array.from(
      new Set([
        customer.id,
        ...(siblingCustomers ?? [])
          .filter((c) => normCustomerKey(c.name) === normCustomerKey(customer.name))
          .map((c) => c.id),
      ]),
    );

    let cpQuery = supabaseAdmin
      .from("customer_products")
      .select("id, sheet_row, sort_order, product:products(id, name, category, image_url, ingredients)")
      .in("customer_id", customerIds);
    if (activeGroupId) cpQuery = cpQuery.eq("sheet_group_id", activeGroupId);
    const { data: cps, error: cpErr } = await cpQuery.order("sheet_row", { ascending: true });
    if (cpErr) throw cpErr;

    // Deduplicate regulars by product ID (or product name) so concurrent syncs
    // can never cause duplicate rows on the customer's order form.
    const dedupedRegularsMap = new Map<string, NonNullable<typeof cps>[number]>();
    for (const r of cps ?? []) {
      const pKey =
        (r.product as { id?: string; name?: string } | null)?.id ??
        (r.product as { name?: string } | null)?.name?.trim().toLowerCase() ??
        String(r.sheet_row);
      dedupedRegularsMap.set(pKey, r);
    }
    const dedupedRegulars = Array.from(dedupedRegularsMap.values()).sort(
      (a, b) => a.sheet_row - b.sheet_row,
    );

    // Show 3 months of history. Never silently auto-delete old orders here —
    // clearing old history is handled explicitly in Admin after notifying.
    const historyCutoffDate = new Date();
    historyCutoffDate.setMonth(historyCutoffDate.getMonth() - 3);
    const historyCutoff = historyCutoffDate.toISOString();

    const todayKey = tomorrowISO();
    const { data: todaySubs } = await supabaseAdmin
      .from("order_submissions")
      .select(
        "id, for_date, total_items, created_at, order_type, message, items:order_submission_items(product_id, product_name, quantity, sheet_row)",
      )
      .eq("customer_id", customer.id)
      .eq("for_date", todayKey)
      .gt("total_items", 0)
      .order("created_at", { ascending: false })
      .limit(1);
    const todayOrder = todaySubs?.[0] ?? null;

    const { count: priorCount } = await supabaseAdmin
      .from("order_submissions")
      .select("id", { count: "exact", head: true })
      .eq("customer_id", customer.id)
      .gt("total_items", 0);

    // ── message is now included in history ──
    const { data: history } = await supabaseAdmin
      .from("order_submissions")
      .select(
        "id, for_date, total_items, created_at, order_type, message, items:order_submission_items(product_name, quantity)",
      )
      .eq("customer_id", customer.id)
      .gt("total_items", 0)
      .gte("created_at", historyCutoff)
      .order("created_at", { ascending: false });

    return {
      customer,
      regulars: dedupedRegulars,
      todayOrder,
      hasPriorOrders: (priorCount ?? 0) > 0,
      history: history ?? [],
    };
  });

// ============================== ORDER SUBMIT ==============================

/**
 * Resolves each submitted item's `sheetRow` against the LIVE active Google
 * Sheet right before writing. If rows were inserted/deleted above this
 * customer on the sheet (or the client had cached row numbers from an earlier
 * day/sheet), this guarantees we always write to the customer's actual current
 * row for that product — or set `sheetRow = 0` so `insertCustomerProductRow`
 * inserts it cleanly under this customer.
 */
function resolveItemsSheetRows(
  customerName: string,
  items: Array<{ sheetRow: number; productName: string }>,
  allRows: string[][],
) {
  const targetCustomerKey = normCustomerKey(customerName);
  const productRowMap = new Map<string, number>();
  for (let i = 1; i < allRows.length; i++) {
    const rCustomer = (allRows[i]?.[0] ?? "").trim();
    const rProduct = (allRows[i]?.[1] ?? "").trim();
    if (!rCustomer || !rProduct) continue;
    if (normCustomerKey(rCustomer) === targetCustomerKey) {
      productRowMap.set(rProduct.toLowerCase(), i + 1);
    }
  }

  for (const item of items) {
    const pKey = item.productName.trim().toLowerCase();
    const liveRow = productRowMap.get(pKey);
    if (liveRow) {
      item.sheetRow = liveRow;
    } else if (item.sheetRow > 0) {
      // Verify the client-supplied row actually belongs to this customer + product
      const rowData = allRows[item.sheetRow - 1];
      const rowCust = (rowData?.[0] ?? "").trim();
      const rowProd = (rowData?.[1] ?? "").trim().toLowerCase();
      if (normCustomerKey(rowCust) !== targetCustomerKey || rowProd !== pKey) {
        item.sheetRow = 0;
      }
    }
  }
}

const SubmitItem = z.object({
  sheetRow: z.number().int().min(0),
  productName: z.string().min(1),
  productId: z.string().uuid().nullable().optional(),
  quantity: z.number().min(0),
});

const SubmitOrderInput = z.object({
  slug: z.string().min(1),
  forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  items: z.array(SubmitItem),
  // Comments must always come through as a single line — strip any
  // newlines/tabs (e.g. from a paste) and collapse the resulting
  // whitespace so nothing can indent or wrap in the sheet/admin view.
  message: z
    .string()
    .optional()
    .default("")
    .transform((v) => v.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim()),
});

export const submitOrder = createServerFn({ method: "POST" })
  .validator((d) => SubmitOrderInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const {
      readCustomerRows,
      writeOrderQuantities,
      writeLateOrderQuantities,
      writeLateOrderQuantitiesToColumnC,
      addOnQuantityToRow,
      addLateOrderQuantityToRow,
      addLateQuantityToColumnC,
      insertCustomerProductRow,
      writeOrderComment,
    } = await import("@/lib/sheets.server");

    const { data: customer, error: cErr } = await supabaseAdmin
      .from("customers")
      .select("id, name")
      .eq("slug", data.slug)
      .maybeSingle();
    if (cErr) throw cErr;
    if (!customer) throw new Error("Unknown customer");

    const positive = data.items.filter((i) => i.quantity > 0);
    const totalItems = positive.reduce((a, b) => a + b.quantity, 0);
    if (positive.length === 0 || totalItems <= 0) {
      throw new Error("Please enter a quantity for at least 1 product before submitting your order.");
    }
    const message = data.message.trim();
    const late = isLateOrder();
    const targetDate = tomorrowISO();

    // Check if this customer ALREADY has a non-empty order for targetDate.
    // If they do (e.g. they had a second tab open and clicked Submit Order
    // again), treat this as an add-on ("added") so we never overwrite their
    // first order or log two "new" / "late" orders for the same day.
    const { count: existingTodayCount } = await supabaseAdmin
      .from("order_submissions")
      .select("id", { count: "exact", head: true })
      .eq("customer_id", customer.id)
      .eq("for_date", targetDate)
      .gt("total_items", 0);
    const hasOrderForToday = (existingTodayCount ?? 0) > 0;

    const allRows = await readCustomerRows();
    resolveItemsSheetRows(customer.name, positive, allRows);

    let insertedAny = false;
    if (!hasOrderForToday) {
      for (const item of positive) {
        if (item.sheetRow === 0) {
          const newRow = await insertCustomerProductRow({
            customerName: customer.name,
            productName: item.productName,
            quantity: late ? 0 : item.quantity,
          });
          item.sheetRow = newRow;
          insertedAny = true;
        }
      }

      if (late) {
        await writeLateOrderQuantities(
          positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        );
        await writeLateOrderQuantitiesToColumnC(
          positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        );
      } else {
        await writeOrderQuantities(
          positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        );
      }
    } else {
      for (const item of positive) {
        if (item.sheetRow === 0) {
          const newRow = await insertCustomerProductRow({
            customerName: customer.name,
            productName: item.productName,
            quantity: 0,
          });
          item.sheetRow = newRow;
          insertedAny = true;
        }
        if (late) {
          await addLateOrderQuantityToRow(item.sheetRow, item.quantity);
          await addLateQuantityToColumnC(item.sheetRow, item.quantity);
        } else {
          await addOnQuantityToRow(item.sheetRow, item.quantity);
        }
      }
    }

    if (message.length > 0) {
      await writeOrderComment(positive.map((i) => i.sheetRow), message);
    }

    const { activeSheetGroupSlug: activeSlug } = await import("@/lib/sheets.server");
    const activeGroupId = await groupIdBySlug(activeSlug());
    const { data: submission, error: sErr } = await supabaseAdmin
      .from("order_submissions")
      .insert({
        customer_id: customer.id,
        ...(activeGroupId ? { sheet_group_id: activeGroupId } : {}),
        for_date: targetDate,
        total_items: totalItems,
        synced_to_sheet: true,
        order_type: hasOrderForToday ? "added" : late ? "late" : "new",
        message,
      })
      .select("id")
      .single();
    if (sErr) throw sErr;

    if (positive.length) {
      const rows = positive.map((i) => ({
        submission_id: submission.id,
        product_id: i.productId ?? null,
        product_name: i.productName,
        quantity: i.quantity,
        sheet_row: i.sheetRow,
      }));
      const { error: iErr } = await supabaseAdmin
        .from("order_submission_items")
        .insert(rows);
      if (iErr) throw iErr;
    }

    return { ok: true, submissionId: submission.id, totalItems, insertedAny };
  });

// ============================== CHANGE ORDER ==============================

export const changeOrder = createServerFn({ method: "POST" })
  .validator((d) => SubmitOrderInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const {
      readCustomerRows,
      writeOrderQuantities,
      insertCustomerProductRow,
      clearAddOnColumns,
      writeOrderComment,
      planChangedRows,
    } = await import("@/lib/sheets.server");

    const { data: customer, error: cErr } = await supabaseAdmin
      .from("customers")
      .select("id, name")
      .eq("slug", data.slug)
      .maybeSingle();
    if (cErr) throw cErr;
    if (!customer) throw new Error("Unknown customer");

    const positive = data.items.filter((i) => i.quantity > 0);
    const totalItems = positive.reduce((a, b) => a + b.quantity, 0);
    if (positive.length === 0 || totalItems <= 0) {
      throw new Error("Please enter a quantity for at least 1 product before saving your order.");
    }
    const message = data.message.trim();

    const allRows = await readCustomerRows();
    const targetKey = normCustomerKey(customer.name);
    const customerRowNumbers: number[] = [];
    for (let i = 1; i < allRows.length; i++) {
      if (normCustomerKey(allRows[i]?.[0] ?? "") === targetKey) {
        customerRowNumbers.push(i + 1);
      }
    }

    resolveItemsSheetRows(customer.name, positive, allRows);
    const changePlan = planChangedRows(allRows, customerRowNumbers, positive);

    if (customerRowNumbers.length) {
      await writeOrderQuantities(
        customerRowNumbers.map((row) => ({ row, quantity: 0 })),
        changePlan.dropped, // only rows removed from the order are marked "changed" here
      );
      await clearAddOnColumns(customerRowNumbers);
    }

    let insertedAny = false;
    for (const item of positive) {
      if (item.sheetRow === 0) {
        const newRow = await insertCustomerProductRow({
          customerName: customer.name,
          productName: item.productName,
          quantity: item.quantity,
        });
        item.sheetRow = newRow;
        insertedAny = true;
      }
    }

    await writeOrderQuantities(
      positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
      changePlan.changed(), // only rows that HAD a quantity and now differ (new orders are not changes)
    );

    if (message.length > 0) {
      await writeOrderComment(positive.map((i) => i.sheetRow), message);
    }

    // ── message now saved to Supabase ──
    const { activeSheetGroupSlug: activeSlug } = await import("@/lib/sheets.server");
    const activeGroupId = await groupIdBySlug(activeSlug());
    const { data: submission, error: sErr } = await supabaseAdmin
      .from("order_submissions")
      .insert({
        customer_id: customer.id,
        ...(activeGroupId ? { sheet_group_id: activeGroupId } : {}),
        // Server-computed, not client-supplied — see submitOrder above.
        for_date: tomorrowISO(),
        total_items: totalItems,
        synced_to_sheet: true,
        order_type: "changed",
        message,
      })
      .select("id")
      .single();
    if (sErr) throw sErr;

    if (positive.length) {
      const rows = positive.map((i) => ({
        submission_id: submission.id,
        product_id: i.productId ?? null,
        product_name: i.productName,
        quantity: i.quantity,
        sheet_row: i.sheetRow,
      }));
      const { error: iErr } = await supabaseAdmin
        .from("order_submission_items")
        .insert(rows);
      if (iErr) throw iErr;
    }

    return { ok: true, submissionId: submission.id, totalItems, insertedAny };
  });

// ============================== ADD-ON ORDER ==============================

export const addOnToOrder = createServerFn({ method: "POST" })
  .validator((d) => SubmitOrderInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const {
      readCustomerRows,
      writeOrderQuantities,
      writeLateOrderQuantities,
      writeLateOrderQuantitiesToColumnC,
      addOnQuantityToRow,
      addLateOrderQuantityToRow,
      addLateQuantityToColumnC,
      insertCustomerProductRow,
      writeOrderComment,
    } = await import("@/lib/sheets.server");

    const { data: customer, error: cErr } = await supabaseAdmin
      .from("customers")
      .select("id, name")
      .eq("slug", data.slug)
      .maybeSingle();
    if (cErr) throw cErr;
    if (!customer) throw new Error("Unknown customer");

    const positive = data.items.filter((i) => i.quantity > 0);
    const totalItems = positive.reduce((a, b) => a + b.quantity, 0);
    if (positive.length === 0 || totalItems <= 0) {
      throw new Error("Please enter a quantity for at least 1 product before submitting your add-on order.");
    }
    const message = data.message.trim();
    const late = isLateOrder();
    const targetDate = tomorrowISO();

    const allRows = await readCustomerRows();
    resolveItemsSheetRows(customer.name, positive, allRows);

    // Guard against stale client tabs: if the customer tapped "+ Add onto
    // Prev Order" from a cached screen left open from yesterday, and they
    // don't actually have a non-empty order for `targetDate` yet, treat this
    // as a brand-new order for today so we overwrite Column C cleanly instead
    // of adding onto yesterday's leftover sheet quantities.
    const { count: existingTodayCount } = await supabaseAdmin
      .from("order_submissions")
      .select("id", { count: "exact", head: true })
      .eq("customer_id", customer.id)
      .eq("for_date", targetDate)
      .gt("total_items", 0);
    const hasOrderForToday = (existingTodayCount ?? 0) > 0;

    if (!hasOrderForToday) {
      for (const item of positive) {
        if (item.sheetRow === 0) {
          const newRow = await insertCustomerProductRow({
            customerName: customer.name,
            productName: item.productName,
            quantity: late ? 0 : item.quantity,
          });
          item.sheetRow = newRow;
        }
      }
      if (late) {
        await writeLateOrderQuantities(
          positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        );
        await writeLateOrderQuantitiesToColumnC(
          positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        );
      } else {
        await writeOrderQuantities(
          positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        );
      }
    } else {
      for (const item of positive) {
        if (item.sheetRow === 0) {
          const newRow = await insertCustomerProductRow({
            customerName: customer.name,
            productName: item.productName,
            quantity: 0,
          });
          item.sheetRow = newRow;
        }
        if (late) {
          // Same split as the new-order path: K keeps the running late
          // total for the LATE tab, C also gets it added (via the same
          // F..Z add-on-column mechanism as a normal add-on, so it doesn't
          // clobber any existing quantity), highlighted red.
          await addLateOrderQuantityToRow(item.sheetRow, item.quantity);
          await addLateQuantityToColumnC(item.sheetRow, item.quantity);
        } else {
          await addOnQuantityToRow(item.sheetRow, item.quantity);
        }
      }
    }

    if (message.length > 0) {
      await writeOrderComment(positive.map((i) => i.sheetRow), message);
    }

    // ── message now saved to Supabase ──
    const { activeSheetGroupSlug: activeSlug } = await import("@/lib/sheets.server");
    const activeGroupId = await groupIdBySlug(activeSlug());
    const { data: submission, error: sErr } = await supabaseAdmin
      .from("order_submissions")
      .insert({
        customer_id: customer.id,
        ...(activeGroupId ? { sheet_group_id: activeGroupId } : {}),
        // Server-computed, not client-supplied — see submitOrder above.
        for_date: targetDate,
        total_items: totalItems,
        synced_to_sheet: true,
        order_type: hasOrderForToday ? "added" : late ? "late" : "new",
        message,
      })
      .select("id")
      .single();
    if (sErr) throw sErr;

    if (positive.length) {
      await supabaseAdmin.from("order_submission_items").insert(
        positive.map((i) => ({
          submission_id: submission.id,
          product_id: i.productId ?? null,
          product_name: i.productName,
          quantity: i.quantity,
          sheet_row: i.sheetRow,
        })),
      );
    }

    return { ok: true, submissionId: submission.id, totalItems };
  });

// ============================== SYNC FROM SHEET ==============================

export const syncFromSheet = createServerFn({ method: "POST" })
  .validator((d) => {
    // The Apps Script trigger now sends { spreadsheetId } — the sheet that
    // was ACTUALLY edited. Older triggers sent 'null' (or nothing). Accept
    // all of it and let resolveSyncSheet decide.
    let parsed: unknown = d;
    if (typeof d === "string") {
      try { parsed = JSON.parse(d); } catch { parsed = null; }
    }
    return z
      .object({ spreadsheetId: z.string().min(1).optional() })
      .parse(parsed && typeof parsed === "object" ? parsed : {});
  })
  .handler(async ({ data }) => {
    const { resolveSyncSheet } = await import("@/lib/sheets.server");
    const { sheetId } = resolveSyncSheet(data.spreadsheetId);
    return runSheetSync(sheetId);
  });

/**
 * Manual "Re-sync" (admin dashboard): syncs BOTH spreadsheets. The button
 * isn't tied to an edit on a specific sheet, and each sync only touches its
 * own sheet's data, so the two can't clash. Also deduplicates and removes
 * any stale customer records that are no longer present on either sheet.
 */
export const syncAllSheets = createServerFn({ method: "POST" }).handler(async () => {
  const { MON_WED_SHEET_ID, THU_SAT_SHEET_ID, getActiveSheetId } = await import("@/lib/sheets.server");
  const activeId = getActiveSheetId();
  let monWed: Awaited<ReturnType<typeof runSheetSync>>;
  let thuSat: Awaited<ReturnType<typeof runSheetSync>>;
  if (activeId === MON_WED_SHEET_ID) {
    thuSat = await runSheetSync(THU_SAT_SHEET_ID);
    monWed = await runSheetSync(MON_WED_SHEET_ID);
  } else {
    monWed = await runSheetSync(MON_WED_SHEET_ID);
    thuSat = await runSheetSync(THU_SAT_SHEET_ID);
  }
  await cleanupDuplicateAndOrphanCustomers([
    ...monWed.activeCustomerIds,
    ...thuSat.activeCustomerIds,
  ]);
  return {
    monWed: { customers: monWed.customers, products: monWed.products, mappings: monWed.mappings },
    thuSat: { customers: thuSat.customers, products: thuSat.products, mappings: thuSat.mappings },
  };
});

/**
 * Merges duplicate customer rows (same normalized key) into the canonical
 * customer row and deletes any customer records not present on either sheet.
 */
async function cleanupDuplicateAndOrphanCustomers(activeIds: string[]): Promise<void> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const activeSet = new Set(activeIds);
  const { data: allCustomers } = await supabaseAdmin
    .from("customers")
    .select("id, name, slug");
  if (!allCustomers?.length) return;

  const canonicalByKey = new Map<string, { id: string; name: string; slug: string }>();
  for (const c of allCustomers) {
    if (activeSet.has(c.id)) {
      canonicalByKey.set(normCustomerKey(c.name), c);
    }
  }

  const obsoleteIds: string[] = [];
  for (const c of allCustomers) {
    if (activeSet.has(c.id)) continue;
    const canonical = canonicalByKey.get(normCustomerKey(c.name));
    if (canonical && canonical.id !== c.id) {
      // Reassign any past order_submissions to the canonical customer before deleting
      await supabaseAdmin
        .from("order_submissions")
        .update({ customer_id: canonical.id })
        .eq("customer_id", c.id);
      obsoleteIds.push(c.id);
    } else {
      // Check if this orphan has any order history; if none, remove it so the
      // Admin customer list matches the sheets cleanly.
      const { count } = await supabaseAdmin
        .from("order_submissions")
        .select("id", { count: "exact", head: true })
        .eq("customer_id", c.id);
      if ((count ?? 0) === 0) {
        obsoleteIds.push(c.id);
      }
    }
  }

  if (obsoleteIds.length) {
    await supabaseAdmin.from("customers").delete().in("id", obsoleteIds);
  }
}

/**
 * The actual sync, shared by syncFromSheet (Apps Script trigger / explicit
 * sheet) and syncAllSheets (admin button).
 *
 * Reads `sheetId` (one of the two physical spreadsheets). driver +
 * sort_order are written to customer_sheet_assignments scoped to that
 * sheet's group, and customer_products rows are delete+reinserted scoped to
 * that group — so a sync from one sheet can never touch the other sheet's
 * data for shared customers.
 *
 * NOTE: keep this a PRIVATE function (no `export`). .functions.ts files
 * are expected to only export server functions — a plain exported function
 * makes the client build pull this whole module (and its server-only
 * imports) into the browser bundle and the production build fails.
 */
async function runSheetSync(sheetId: string): Promise<{
  customers: number;
  products: number;
  mappings: number;
  activeCustomerIds: string[];
}> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { readCustomerRows, readProductRows, sheetGroupSlugFor } = await import("@/lib/sheets.server");

  const groupSlug = sheetGroupSlugFor(sheetId) ?? "mon_tue_wed"; // only known IDs reach here
  const groupId = await groupIdBySlug(groupSlug); // null until the migration is applied

  const productRows = await readProductRows(sheetId);
  const customerRows = await readCustomerRows(sheetId);

  const isSentinel = (s: string) => /insert products above/i.test(s);
  const productMap = new Map<string, string | null>();
  for (const r of productRows.slice(1)) {
    const name = (r?.[0] ?? "").trim();
    if (!name || isSentinel(name)) continue;
    productMap.set(name, (r?.[1] ?? "").trim() || null);
  }
  for (const r of customerRows.slice(1)) {
    const p = (r?.[1] ?? "").trim();
    if (p && !isSentinel(p) && !productMap.has(p)) productMap.set(p, null);
  }

  const { data: existingProducts } = await supabaseAdmin
    .from("products")
    .select("id, name, category, image_url");
  const existingByName = new Map((existingProducts ?? []).map((p) => [p.name, p]));

  // Batched product writes (per-row inserts/updates made full-sheet syncs
  // too slow for the 30s serverless request timeout).
  const newProductRows: Array<{ name: string; category: string | null }> = [];
  const categoryUpdates: Array<{ id: string; category: string | null }> = [];
  for (const [name, category] of productMap) {
    const ex = existingByName.get(name);
    if (ex) {
      if ((ex.category ?? null) !== category) categoryUpdates.push({ id: ex.id, category });
    } else {
      newProductRows.push({ name, category });
    }
  }
  if (newProductRows.length) {
    const { data: ins, error: insErr } = await supabaseAdmin
      .from("products")
      .insert(newProductRows)
      .select("id, name, category, image_url");
    if (insErr) throw insErr;
    for (const p of ins ?? []) existingByName.set(p.name, p);
  }
  if (categoryUpdates.length) {
    // Grouped batched UPDATE — deliberately NOT upsert: upsert's default
    // (defaultToNull=true) re-sets every non-payload column (name,
    // created_at, …) to NULL on conflict, which crashes on NOT NULL.
    const nullIds: string[] = [];
    const catIds = new Map<string, string[]>();
    for (const u of categoryUpdates) {
      if (u.category == null) {
        nullIds.push(u.id);
      } else {
        const arr = catIds.get(u.category) ?? [];
        arr.push(u.id);
        catIds.set(u.category, arr);
      }
    }
    if (nullIds.length) {
      const { error } = await supabaseAdmin
        .from("products")
        .update({ category: null })
        .in("id", nullIds);
      if (error) throw error;
    }
    for (const [cat, ids] of catIds) {
      const { error } = await supabaseAdmin
        .from("products")
        .update({ category: cat })
        .in("id", ids);
      if (error) throw error;
    }
  }

  // Key by normalized customer name (case-insensitive, collapsed spaces) so
  // minor spelling differences between Mon–Wed and Thu–Sat (e.g. "EXCEL" vs
  // "Excel", "HOLY  FAMILY" vs "HOLY FAMILY", "CHIP World" vs "Chip World")
  // don't split a customer into duplicate "-2" links.
  const seen = new Map<string, { displayName: string; driver: string | null; order: number }>();
  let order = 0;
  for (const r of customerRows.slice(1)) {
    const rawName = (r?.[0] ?? "").trim().replace(/\s+/g, " ");
    if (!rawName) continue;
    const key = normCustomerKey(rawName);
    if (seen.has(key)) continue;
    order += 1;
    seen.set(key, { displayName: rawName, driver: (r?.[3] ?? "").trim() || null, order });
  }

  const { data: existingCustomers } = await supabaseAdmin
    .from("customers")
    .select("id, name, slug");
  // Prefer the canonical customer row (not a "-2" duplicate, and preferring
  // "foodmania" over "food-mania") when two existing DB rows normalize to the same key.
  const isPreferredCustomerRow = (
    candidate: { id: string; name: string; slug: string },
    current: { id: string; name: string; slug: string },
  ) => {
    const candIsDup = /-\d+$/.test(candidate.slug) && !/\d+$/.test(candidate.name.trim());
    const currIsDup = /-\d+$/.test(current.slug) && !/\d+$/.test(current.name.trim());
    if (candIsDup !== currIsDup) return !candIsDup;
    if (candidate.slug === "foodmania" && current.slug === "food-mania") return true;
    if (current.slug === "foodmania" && candidate.slug === "food-mania") return false;
    return false;
  };
  const existingByKey = new Map<string, { id: string; name: string; slug: string }>();
  for (const c of existingCustomers ?? []) {
    const k = normCustomerKey(c.name);
    const prev = existingByKey.get(k);
    if (!prev || isPreferredCustomerRow(c, prev)) {
      existingByKey.set(k, c);
    }
  }
  const slugUsed = new Set<string>((existingCustomers ?? []).map((c) => c.slug));

  // New customers are inserted in ONE batch (per-row inserts made this too
  // slow for the 30s serverless request timeout).
  const newCustomerRows: Array<{ name: string; slug: string }> = [];
  for (const [key, info] of seen) {
    if (existingByKey.has(key)) continue;
    let s = slugify(info.displayName);
    const base = s;
    let i = 2;
    while (slugUsed.has(s)) s = `${base}-${i++}`;
    slugUsed.add(s);
    newCustomerRows.push({ name: info.displayName, slug: s });
  }
  if (newCustomerRows.length) {
    const { data: ins, error: insErr } = await supabaseAdmin
      .from("customers")
      .insert(newCustomerRows)
      .select("id, name, slug");
    if (insErr) throw insErr;
    for (const c of ins ?? []) existingByKey.set(normCustomerKey(c.name), c);
  }

  const seenKeys = Array.from(seen.keys());
  const missing = seenKeys.filter((k) => !existingByKey.has(k));
  if (missing.length) {
    throw new Error(
      `Sync could not create new customers: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""}`,
    );
  }

  // ── driver + sort_order, batched ──
  // Per-sheet (customer_sheet_assignments) when the sheet-groups migration
  // is applied; legacy global columns otherwise. Per-row UPDATEs here used
  // to take ~30s for a full sheet and timed the serverless request out —
  // which is what left customer_products wiped from a half-finished sync.
  if (groupId) {
    const assignmentRows = seenKeys.map((key) => ({
      customer_id: (existingByKey.get(key) as { id: string }).id,
      sheet_group_id: groupId,
      driver: seen.get(key)!.driver,
      sort_order: seen.get(key)!.order,
    }));
    const batchSize = 500;
    for (let i = 0; i < assignmentRows.length; i += batchSize) {
      // defaultToNull: false — otherwise the conflict-UPDATE would reset
      // created_at (and any other non-payload column) to NULL.
      const { error: aErr } = await supabaseAdmin
        .from("customer_sheet_assignments")
        .upsert(assignmentRows.slice(i, i + batchSize), {
          onConflict: "customer_id,sheet_group_id",
          defaultToNull: false,
        });
      if (aErr) throw aErr;
    }
    // Remove stale assignments for this sheet group that are no longer on this sheet
    const activeIdsForSheet = seenKeys.map((k) => (existingByKey.get(k) as { id: string }).id);
    const { data: currentGroupAssigns } = await supabaseAdmin
      .from("customer_sheet_assignments")
      .select("id, customer_id")
      .eq("sheet_group_id", groupId);
    const activeSetForSheet = new Set(activeIdsForSheet);
    const staleAssignIds = (currentGroupAssigns ?? [])
      .filter((a) => !activeSetForSheet.has(a.customer_id))
      .map((a) => a.id);
    if (staleAssignIds.length) {
      await supabaseAdmin
        .from("customer_sheet_assignments")
        .delete()
        .in("id", staleAssignIds);
    }
  }

  // Always keep customers.driver and customers.sort_order in sync too so
  // no customer is left with sort_order=0 floating to the top of Admin.
  // Include name + slug because Postgres evaluates NOT NULL constraints on
  // the INSERT tuple before ON CONFLICT (id) DO UPDATE runs.
  const globalRows = seenKeys.map((key) => {
    const ex = existingByKey.get(key) as { id: string; name: string; slug: string };
    return {
      id: ex.id,
      name: ex.name,
      slug: ex.slug,
      driver: seen.get(key)!.driver,
      sort_order: seen.get(key)!.order,
    };
  });
  if (globalRows.length) {
    const { error: gErr } = await supabaseAdmin
      .from("customers")
      .upsert(globalRows, { onConflict: "id", defaultToNull: false });
    if (gErr) throw gErr;
  }

  const customersTouched = seenKeys.length;

  const cId = new Map(Array.from(existingByKey.entries()).map(([k, c]) => [k, c.id]));
  const pId = new Map(Array.from(existingByName.entries()).map(([n, p]) => [n, p.id]));

  const cpPayload: Array<{
    customer_id: string;
    product_id: string;
    sheet_row: number;
    sort_order: number;
  }> = [];
  const counters = new Map<string, number>();
  for (let i = 1; i < customerRows.length; i++) {
    const r = customerRows[i];
    const cname = (r?.[0] ?? "").trim();
    const pname = (r?.[1] ?? "").trim();
    if (!cname || !pname) continue;
    const ckey = normCustomerKey(cname);
    const customer_id = cId.get(ckey);
    const product_id = pId.get(pname);
    if (!customer_id || !product_id) continue;
    const next = (counters.get(ckey) ?? 0) + 1;
    counters.set(ckey, next);
    cpPayload.push({
      customer_id,
      product_id,
      sheet_row: i + 1,
      sort_order: next,
    });
  }

  if (cpPayload.length) {
    // Capture existing customer_products IDs for this sheet group FIRST, then
    // insert the new rows, and only delete the old IDs AFTER the insert
    // completes. That way, if a customer opens their link (or refetches) while
    // a background sync is running, customer_products is NEVER momentarily
    // empty between DELETE and Batch 2 INSERT.
    let oldIds: string[] = [];
    if (groupId) {
      const { data: oldRows } = await supabaseAdmin
        .from("customer_products")
        .select("id")
        .eq("sheet_group_id", groupId);
      oldIds = (oldRows ?? []).map((r) => r.id);
    } else {
      const customerIds = Array.from(new Set(cpPayload.map((x) => x.customer_id)));
      const { data: oldRows } = await supabaseAdmin
        .from("customer_products")
        .select("id")
        .in("customer_id", customerIds);
      oldIds = (oldRows ?? []).map((r) => r.id);
    }

    const rows = groupId
      ? cpPayload.map((x) => ({ ...x, sheet_group_id: groupId }))
      : cpPayload;
    const batchSize = 500;
    for (let i = 0; i < rows.length; i += batchSize) {
      const { error } = await supabaseAdmin
        .from("customer_products")
        .insert(rows.slice(i, i + batchSize));
      if (error) throw error;
    }

    for (let i = 0; i < oldIds.length; i += batchSize) {
      const { error: delErr } = await supabaseAdmin
        .from("customer_products")
        .delete()
        .in("id", oldIds.slice(i, i + batchSize));
      if (delErr) throw delErr;
    }
  }

  return {
    customers: customersTouched,
    products: productMap.size,
    mappings: cpPayload.length,
    activeCustomerIds: seenKeys.map((k) => (existingByKey.get(k) as { id: string }).id),
  };
}

export const ensureSeeded = createServerFn({ method: "GET" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { count } = await supabaseAdmin
    .from("customers")
    .select("id", { count: "exact", head: true });
  if ((count ?? 0) > 0) return { seeded: false };
  // Seed from BOTH spreadsheets — customers that only order on one side of
  // the week exist on only one of the sheets.
  const { MON_WED_SHEET_ID, THU_SAT_SHEET_ID } = await import("@/lib/sheets.server");
  await runSheetSync(MON_WED_SHEET_ID);
  await runSheetSync(THU_SAT_SHEET_ID);
  return { seeded: true };
});

export const autoSyncIfStale = createServerFn({ method: "GET" }).handler(async () => {
  await maybeAutoSync();
  return { ok: true };
});

// ============================== ACTIVE SHEET INFO ==============================

export const getActiveSheetInfo = createServerFn({ method: "GET" }).handler(async () => {
  const { getActiveSheetUrl, getActiveSheetLabel } = await import("@/lib/sheets.server");
  return {
    url: getActiveSheetUrl(),
    label: getActiveSheetLabel(),
  };
});

// ============================== ADMIN ==============================

export const listSubmissions = createServerFn({ method: "GET" })
  .validator((d: { customerId?: string; limit?: number }) =>
    z.object({ customerId: z.string().uuid().optional(), limit: z.number().int().min(1).max(10000).optional() }).parse(d),
  )
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // 6-week (42-day) history window — the old 3-month window shipped far
    // too many rows to the browser on every load and every 30s refresh.
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 42);
    const cutoffISO = cutoffDate.toISOString();

    const maxRows = data.limit ?? 5000;
    const pageSize = 1000;
    const allRows: Array<{
      id: string;
      for_date: string;
      total_items: number;
      created_at: string;
      order_type: string | null;
      message: string | null;
      customer: { id: string; name: string; slug: string } | null;
    }> = [];

    for (let offset = 0; offset < maxRows; offset += pageSize) {
      let q = supabaseAdmin
        .from("order_submissions")
        .select("id, for_date, total_items, created_at, order_type, message, customer:customers(id, name, slug)")
        .gte("created_at", cutoffISO)
        .gt("total_items", 0)
        .order("created_at", { ascending: false })
        .range(offset, offset + pageSize - 1);
      if (data.customerId) q = q.eq("customer_id", data.customerId);
      const { data: rows, error } = await q;
      if (error) throw error;
      if (!rows?.length) break;
      allRows.push(...(rows as any));
      if (rows.length < pageSize) break;
    }

    // Self-heal any second/subsequent submission on the same (customer, for_date)
    // that was previously marked "late" instead of "added" (e.g. Rio Douro's
    // late add-on before the order_type ternary fix).
    const byCustDate = new Map<string, typeof allRows>();
    for (const r of allRows) {
      const cid = r.customer?.id;
      if (!cid) continue;
      const k = `${cid}_${r.for_date}`;
      const list = byCustDate.get(k) ?? [];
      list.push(r);
      byCustDate.set(k, list);
    }
    const idsToMarkAdded: string[] = [];
    for (const list of byCustDate.values()) {
      if (list.length <= 1) continue;
      // Sort oldest-first
      const chronological = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at));
      for (let i = 1; i < chronological.length; i++) {
        const sub = chronological[i];
        if (sub.order_type === "late") {
          sub.order_type = "added";
          idsToMarkAdded.push(sub.id);
        }
      }
    }
    if (idsToMarkAdded.length > 0) {
      await supabaseAdmin
        .from("order_submissions")
        .update({ order_type: "added" })
        .in("id", idsToMarkAdded);
    }

    return allRows;
  });

export const getHistoryRetentionInfo = createServerFn({ method: "GET" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - 42);
  const cutoffISO = cutoffDate.toISOString();

  // Check if any submissions are older than 6 weeks (42 days), or within 7 days of reaching 6 weeks
  const warnDate = new Date();
  warnDate.setDate(warnDate.getDate() - 42 + 7);
  const warnISO = warnDate.toISOString();

  const [
    { count: expiredCount },
    { count: expiringSoonCount },
    { data: oldestRows },
    { count: totalActiveCount },
  ] = await Promise.all([
    supabaseAdmin
      .from("order_submissions")
      .select("id", { count: "exact", head: true })
      .lt("created_at", cutoffISO),
    supabaseAdmin
      .from("order_submissions")
      .select("id", { count: "exact", head: true })
      .gte("created_at", cutoffISO)
      .lt("created_at", warnISO),
    supabaseAdmin
      .from("order_submissions")
      .select("created_at, for_date")
      .order("created_at", { ascending: true })
      .limit(1),
    supabaseAdmin
      .from("order_submissions")
      .select("id", { count: "exact", head: true })
      .gte("created_at", cutoffISO),
  ]);

  const oldestCreatedAt = oldestRows?.[0]?.created_at ?? null;
  let nextClearDateISO: string | null = null;
  if (oldestCreatedAt) {
    const d = new Date(oldestCreatedAt);
    d.setDate(d.getDate() + 42);
    nextClearDateISO = d.toISOString().slice(0, 10);
  }

  return {
    cutoffDateISO: cutoffISO.slice(0, 10),
    expiredCount: expiredCount ?? 0,
    expiringSoonCount: expiringSoonCount ?? 0,
    totalActiveCount: totalActiveCount ?? 0,
    oldestCreatedAt,
    nextClearDateISO,
  };
});

export const clearOldOrderHistory = createServerFn({ method: "POST" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - 42);
  const cutoffISO = cutoffDate.toISOString();

  const { count } = await supabaseAdmin
    .from("order_submissions")
    .select("id", { count: "exact", head: true })
    .lt("created_at", cutoffISO);

  if ((count ?? 0) > 0) {
    const { error } = await supabaseAdmin
      .from("order_submissions")
      .delete()
      .lt("created_at", cutoffISO);
    if (error) throw error;
  }

  return {
    deletedCount: count ?? 0,
    cutoffDateISO: cutoffISO.slice(0, 10),
  };
});

export const getSubmissionDetail = createServerFn({ method: "GET" })
  .validator((d: { id: string }) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: sub, error } = await supabaseAdmin
      .from("order_submissions")
      .select("id, for_date, total_items, created_at, order_type, message, customer:customers(id, name, slug)")
      .eq("id", data.id)
      .maybeSingle();
    if (error) throw error;
    if (!sub) return null;
    const { data: items, error: iErr } = await supabaseAdmin
      .from("order_submission_items")
      .select("product_name, quantity, sheet_row")
      .eq("submission_id", data.id)
      .order("product_name", { ascending: true });
    if (iErr) throw iErr;
    return { ...sub, items: items ?? [] };
  });

export const analyticsOverview = createServerFn({ method: "GET" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  // Match the order-history retention window (6 weeks) — older rows get
  // cleared away anyway. Crucially, everything is AGGREGATED HERE on the
  // server: the old version shipped every submission with every item line to
  // the browser (and re-fetched it constantly), which is what made the admin
  // dashboard slow. The response is now a few hundred bytes.
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - 42);
  const cutoffISO = cutoffDate.toISOString();

  // 1) Per-day totals + per-customer totals (submissions only — no items join).
  const pageSize = 1000;
  const dailyMap = new Map<string, number>();
  const customerMap = new Map<string, number>();
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const { data: rows, error } = await supabaseAdmin
      .from("order_submissions")
      .select("for_date, total_items, customer:customers(name)")
      .gte("created_at", cutoffISO)
      .gt("total_items", 0)
      .order("for_date", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!rows?.length) break;
    for (const r of rows as any[]) {
      const d = String(r.for_date).slice(0, 10);
      dailyMap.set(d, (dailyMap.get(d) ?? 0) + (r.total_items ?? 0));
      const cname = r.customer?.name ?? "—";
      customerMap.set(cname, (customerMap.get(cname) ?? 0) + (r.total_items ?? 0));
    }
    if (rows.length < pageSize) break;
  }

  // 2) Per-product totals (items inner-joined to submissions for the window).
  const productMap = new Map<string, number>();
  for (let offset = 0; offset < 20000; offset += pageSize) {
    const { data: rows, error } = await supabaseAdmin
      .from("order_submission_items")
      .select("product_name, quantity, submission:order_submissions!inner(created_at)")
      .gte("submission.created_at", cutoffISO)
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!rows?.length) break;
    for (const r of rows as any[]) {
      productMap.set(r.product_name, (productMap.get(r.product_name) ?? 0) + (r.quantity ?? 0));
    }
    if (rows.length < pageSize) break;
  }

  const daily = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([for_date, items]) => ({ for_date, items }));
  const topProducts = Array.from(productMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, qty]) => ({ name, qty }));
  const topCustomers = Array.from(customerMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, qty]) => ({ name, qty }));

  return { daily, topProducts, topCustomers };
});

// ============================== EXPORT ORDERS ==============================

const ExportOrdersInput = z.object({
  forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export type ExportOrderRow = {
  customer: string;
  product: string;
  quantity: number;
  driver: string;
  message: string;
};

const EXPORT_BAND_COLORS = ["FFFDF6E3", "FFEAF4FB", "FFFBEAF0", "FFEFF7EA"];

function buildFlatDetailSheet(workbook: import("exceljs").Workbook, rows: ExportOrderRow[]) {
  const sheet = workbook.addWorksheet("Customer Order Details", {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  sheet.columns = [
    { header: "Customers", key: "customer", width: 28 },
    { header: "Product", key: "product", width: 32 },
    { header: "Quantity", key: "quantity", width: 12 },
    { header: "Driver", key: "driver", width: 16 },
    // ── Comments column now populated from Supabase ──
    { header: "Comments", key: "comments", width: 40 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC8362B" } };
  headerRow.alignment = { vertical: "middle" };

  let bandIndex = -1;
  let lastCustomer: string | null = null;

  for (const r of rows) {
    if (r.customer !== lastCustomer) {
      bandIndex = (bandIndex + 1) % EXPORT_BAND_COLORS.length;
      lastCustomer = r.customer;
    }
    const row = sheet.addRow({
      customer: r.customer,
      product: r.product,
      quantity: r.quantity,
      driver: r.driver,
      // Only write the message on the first product row per submission to
      // avoid repeating it on every single product line.
      comments: r.message,
    });
    row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: EXPORT_BAND_COLORS[bandIndex] } };
    row.eachCell((cell) => {
      cell.border = { bottom: { style: "thin", color: { argb: "FFE8DCC8" } } };
    });
  }

  sheet.getColumn(3).alignment = { horizontal: "center" };
}

function buildProductTotalsSheet(
  workbook: import("exceljs").Workbook,
  sheetName: string,
  productHeaderLabel: string,
  rows: ExportOrderRow[],
) {
  const sheet = workbook.addWorksheet(sheetName, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: productHeaderLabel, key: "product", width: 36 },
    { header: "Quantity", key: "quantity", width: 14 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC8362B" } };
  headerRow.alignment = { vertical: "middle" };

  if (!rows.length) {
    const emptyRow = sheet.addRow({ product: "No orders in this category for this date", quantity: "" });
    emptyRow.font = { italic: true, color: { argb: "FF8B6F4E" } };
    return;
  }

  const totals = new Map<string, number>();
  for (const r of rows) {
    const qty = Number.isFinite(r.quantity) ? r.quantity : 0;
    totals.set(r.product, (totals.get(r.product) ?? 0) + qty);
  }

  const productNames = Array.from(totals.keys()).sort((a, b) => a.localeCompare(b));
  for (const pName of productNames) {
    sheet.addRow({ product: pName, quantity: totals.get(pName) });
  }

  sheet.getColumn(2).alignment = { horizontal: "center" };
}

async function buildProductCategoryMap(): Promise<Map<string, string>> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin.from("products").select("name, category");
  if (error) throw error;

  const map = new Map<string, string>();
  for (const p of data ?? []) {
    const key = (p.name ?? "").trim().toLowerCase();
    if (!key) continue;
    const category = (p.category ?? "").trim().toUpperCase();
    if (!map.has(key) || (!map.get(key) && category)) {
      map.set(key, category);
    }
  }
  return map;
}

async function buildOrdersWorkbookBase64(rows: ExportOrderRow[]): Promise<string> {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Portugal Bakery Admin";
  workbook.created = new Date();

  buildFlatDetailSheet(workbook, rows);

  const categoryMap = await buildProductCategoryMap();
  const freezerRows: ExportOrderRow[] = [];
  const productionRows: ExportOrderRow[] = [];
  const uncategorizedRows: ExportOrderRow[] = [];

  for (const r of rows) {
    const category = categoryMap.get(r.product.trim().toLowerCase());
    if (category === "FREEZER") freezerRows.push(r);
    else if (category === "PRODUCTION") productionRows.push(r);
    else uncategorizedRows.push(r);
  }

  buildProductTotalsSheet(workbook, "Freezer", "PRODUCT NAME FOR FREEZER", freezerRows);
  buildProductTotalsSheet(workbook, "Production", "PRODUCT NAME FOR PRODUCTION", productionRows);
  if (uncategorizedRows.length) {
    buildProductTotalsSheet(workbook, "Uncategorized", "PRODUCT NAME (UNCATEGORIZED)", uncategorizedRows);
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer).toString("base64");
}

export const exportOrdersForDate = createServerFn({ method: "GET" })
  .validator((d) => ExportOrdersInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // ── message is now selected so it appears in the export ──
    const { data: subs, error } = await supabaseAdmin
      .from("order_submissions")
      .select(
        "id, created_at, message, customer:customers(name, driver), items:order_submission_items(product_name, quantity)",
      )
      .eq("for_date", data.forDate)
      .order("created_at", { ascending: true });
    if (error) throw error;

    // Which sheet does this DELIVERY day belong to? Same rule as
    // getActiveSheetId: delivery on Thu/Fri/Sat → Thu–Sat sheet.
    const dow = new Date(`${data.forDate}T00:00:00Z`).getUTCDay(); // 0=Sun..6=Sat
    const groupSlug = dow === 4 || dow === 5 || dow === 6 ? "thu_fri_sat" : "mon_tue_wed";
    const groupId = await groupIdBySlug(groupSlug);

    // Driver for each customer ON THAT SHEET (drivers are per-sheet now;
    // falls back to the deprecated global customers.driver when there's no
    // per-sheet assignment for the customer).
    const driverByCustomer = new Map<string, string>();
    if (groupId) {
      const { data: assigns } = await supabaseAdmin
        .from("customer_sheet_assignments")
        .select("driver, customer:customers(id, name)")
        .eq("sheet_group_id", groupId);
      for (const a of assigns ?? []) {
        const n = (a as any).customer?.name;
        if (n) driverByCustomer.set(n, (a as any).driver ?? "");
      }
    }

    const rows: ExportOrderRow[] = [];
    for (const s of subs ?? []) {
      const customerName = s.customer?.name ?? "—";
      const driver = driverByCustomer.has(customerName)
        ? driverByCustomer.get(customerName)!
        : s.customer?.driver ?? "";
      const message = s.message ?? "";
      const itemList = s.items ?? [];

      // Write the message only on the first product row so it doesn't
      // repeat on every line — just like a "notes" field per order.
      itemList.forEach((it, idx) => {
        rows.push({
          customer: customerName,
          product: it.product_name,
          quantity: it.quantity,
          driver,
          message: idx === 0 ? message : "",
        });
      });
    }
    rows.sort((a, b) => a.customer.localeCompare(b.customer) || a.product.localeCompare(b.product));

    if (!rows.length) {
      return { forDate: data.forDate, rows, fileBase64: null };
    }

    const fileBase64 = await buildOrdersWorkbookBase64(rows);
    return { forDate: data.forDate, rows, fileBase64 };
  });

export const setProductImageUrl = createServerFn({ method: "POST" })
  .validator((d: { productId: string; imageUrl: string | null }) =>
    z.object({ productId: z.string().uuid(), imageUrl: z.string().url().nullable() }).parse(d),
  )
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("products")
      .update({ image_url: data.imageUrl })
      .eq("id", data.productId);
    if (error) throw error;
    return { ok: true };
  });

const NewCustomerInput = z.object({
  name: z.string().min(1),
  driver: z.string().default("Collection"),
  // Starter / regular products for the sheet. Optional: a customer can be
  // created with no regular products and get their rows appended the first
  // time an extra product is added for them from the Manual Orders tab.
  productIds: z.array(z.string().uuid()).default([]),
});

export const createCustomerInSheet = createServerFn({ method: "POST" })
  .validator((d) => NewCustomerInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { appendCustomerRows } = await import("@/lib/sheets.server");

    const cleanName = data.name.replace(/\s+/g, " ").trim();
    if (!cleanName) throw new Error("Customer name is required");

    // Guard against creating a duplicate of an existing customer
    // (same name once punctuation/case/spacing is normalised).
    const { data: allCusts } = await supabaseAdmin.from("customers").select("id, name, slug");
    const dupe = (allCusts ?? []).find((c) => normCustomerKey(c.name) === normCustomerKey(cleanName));
    if (dupe) {
      throw new Error(
        `A customer called "${dupe.name}" already exists — pick them from the list instead of creating a duplicate.`,
      );
    }

    let products: Array<{ id: string; name: string }> = [];
    if (data.productIds.length) {
      const { data: prods, error: pErr } = await supabaseAdmin
        .from("products")
        .select("id, name")
        .in("id", data.productIds);
      if (pErr) throw pErr;
      // Keep the order the admin picked them in (grouped by category order sent from UI)
      const byId = new Map((prods ?? []).map((p) => [p.id, p]));
      products = data.productIds.map((id) => byId.get(id)).filter(Boolean) as Array<{
        id: string;
        name: string;
      }>;
    }

    let startRow = 0;
    if (products.length) {
      startRow = await appendCustomerRows(
        products.map((p) => ({ customer: cleanName, product: p.name, driver: data.driver })),
      );
      if (!startRow) throw new Error("Sheet did not return inserted row range");
    }

    let slug = slugify(cleanName);
    const base = slug;
    let i = 2;
    while (true) {
      const { data: exists } = await supabaseAdmin
        .from("customers")
        .select("id")
        .eq("slug", slug)
        .maybeSingle();
      if (!exists) break;
      slug = `${base}-${i++}`;
    }

    const { data: newCustomer, error: cErr } = await supabaseAdmin
      .from("customers")
      .insert({ name: cleanName, slug, driver: data.driver, sort_order: 9999 })
      .select("id, slug")
      .single();
    if (cErr) throw cErr;

    // The rows were appended to the ACTIVE sheet — tag the mapping with
    // that sheet's group and record the per-sheet driver assignment.
    const { activeSheetGroupSlug } = await import("@/lib/sheets.server");
    const activeGroupId = await groupIdBySlug(activeSheetGroupSlug());
    if (activeGroupId) {
      await supabaseAdmin
        .from("customer_sheet_assignments")
        .insert({
          customer_id: newCustomer.id,
          sheet_group_id: activeGroupId,
          driver: data.driver,
          sort_order: 9999,
        });
    }

    if (products.length) {
      const cpRows = products.map((p, idx) => ({
        customer_id: newCustomer.id,
        product_id: p.id,
        sheet_row: startRow + idx,
        sort_order: idx + 1,
        ...(activeGroupId ? { sheet_group_id: activeGroupId } : {}),
      }));
      const { error: cpErr } = await supabaseAdmin.from("customer_products").insert(cpRows);
      if (cpErr) throw cpErr;
    }

    return { ok: true, slug: newCustomer.slug, startRow, count: products.length };
  });

// ============================== DRIVERS ==============================

export const getDriverAssignments = createServerFn({ method: "GET" }).handler(async () => {
  const { readDriverAssignments, getActiveSheetLabel } = await import("@/lib/sheets.server");
  const { customers, driverOptions } = await readDriverAssignments();
  return {
    customers: customers.map((c) => ({ name: c.name, driver: c.driver })),
    driverOptions,
    sheetLabel: getActiveSheetLabel(),
  };
});

const SaveDriverInput = z.object({
  customerName: z.string().min(1),
  driver: z.string().min(1),
});

export const saveCustomerDriver = createServerFn({ method: "POST" })
  .validator((d) => SaveDriverInput.parse(d))
  .handler(async ({ data }) => {
    const { writeCustomerDriver, activeSheetGroupSlug } = await import("@/lib/sheets.server");
    const rowsUpdated = await writeCustomerDriver(data.customerName, data.driver);
    if (rowsUpdated === 0) {
      throw new Error(`No sheet rows found for customer "${data.customerName}"`);
    }

    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      await supabaseAdmin
        .from("customers")
        .update({ driver: data.driver })
        .eq("name", data.customerName);

      // Also update the per-sheet assignment for the ACTIVE sheet (the
      // sheet writeCustomerDriver just wrote to).
      const groupId = await groupIdBySlug(activeSheetGroupSlug());
      if (groupId) {
        const { data: cRow } = await supabaseAdmin
          .from("customers")
          .select("id")
          .eq("name", data.customerName)
          .maybeSingle();
        if (cRow) {
          const { data: existing } = await supabaseAdmin
            .from("customer_sheet_assignments")
            .select("id")
            .eq("customer_id", cRow.id)
            .eq("sheet_group_id", groupId)
            .maybeSingle();
          if (existing) {
            await supabaseAdmin
              .from("customer_sheet_assignments")
              .update({ driver: data.driver })
              .eq("id", existing.id);
          } else {
            await supabaseAdmin
              .from("customer_sheet_assignments")
              .insert({ customer_id: cRow.id, sheet_group_id: groupId, driver: data.driver });
          }
        }
      }
    } catch {
      // non-fatal
    }

    return { ok: true, rowsUpdated };
  });

// ============================== ESTIMATES ==============================

const SECTION_SENTINEL_RE = /insert products above/i;
const StockSection = z.enum(["Production", "Freezer"]);

/**
 * Production + Freezer print lists, read from the sheet's own tabs
 * ("COMBINED SUBTOTALS" for production, "FREEZER" A + C for the freezer).
 */
export const getProductionSheetLists = createServerFn({ method: "GET" }).handler(async () => {
  const { readProductionAndFreezerLists, getActiveSheetLabel } = await import("@/lib/sheets.server");
  const lists = await readProductionAndFreezerLists();
  return { ...lists, sheetLabel: getActiveSheetLabel(), fetchedAt: new Date().toISOString() };
});

/** The sheet's own "LOADING SHEET" tab, grouped by driver (for the Loading Sheet screen). */
export const getLoadingSheet = createServerFn({ method: "GET" }).handler(async () => {
  const { readLoadingSheet, getActiveSheetLabel, getActiveSheetUrl } = await import("@/lib/sheets.server");
  const data = await readLoadingSheet();
  return {
    ...data,
    sheetLabel: getActiveSheetLabel(),
    sheetUrl: getActiveSheetUrl(),
    fetchedAt: new Date().toISOString(),
  };
});

export const getEstimateProducts = createServerFn({ method: "GET" })
  .validator((d: { section: "Production" | "Freezer" }) =>
    z.object({ section: StockSection }).parse(d),
  )
  .handler(async ({ data }) => {
    const { readSectionRows } = await import("@/lib/sheets.server");
    const rows = await readSectionRows(data.section);
    return rows
      .filter((r) => !SECTION_SENTINEL_RE.test(r.name))
      .map((r) => ({
        id: r.row,
        name: r.name,
        quantity: r.estimate,
      }));
  });

const EstimateUpdate = z.object({ row: z.number().int().min(1), quantity: z.number().int().min(0) });
const SaveEstimatesInput = z.object({
  section: StockSection,
  updates: z.array(EstimateUpdate),
});

export const saveEstimates = createServerFn({ method: "POST" })
  .validator((d) => SaveEstimatesInput.parse(d))
  .handler(async ({ data }) => {
    if (!data.updates.length) return { ok: true, updated: 0 };
    const { writeSectionColumn } = await import("@/lib/sheets.server");
    await writeSectionColumn(
      data.section,
      "G",
      data.updates.map((u) => ({ row: u.row, quantity: u.quantity })),
    );
    return { ok: true, updated: data.updates.length };
  });

// ============================== PRODUCT STOCKS ==============================

export const getProductStocks = createServerFn({ method: "GET" })
  .validator((d: { section: "Production" | "Freezer" }) =>
    z.object({ section: StockSection }).parse(d),
  )
  .handler(async ({ data }) => {
    const { readSectionRows } = await import("@/lib/sheets.server");
    const rows = await readSectionRows(data.section);
    return rows
      .filter((r) => !SECTION_SENTINEL_RE.test(r.name))
      .map((r) => ({
        id: r.row,
        name: r.name,
        quantity: r.stock,
      }));
  });

const StockUpdate = z.object({ row: z.number().int().min(1), quantity: z.number().int().min(0) });
const SaveStocksInput = z.object({ section: StockSection, updates: z.array(StockUpdate) });

export const saveProductStocks = createServerFn({ method: "POST" })
  .validator((d) => SaveStocksInput.parse(d))
  .handler(async ({ data }) => {
    if (!data.updates.length) return { ok: true, updated: 0 };
    const { writeSectionColumn } = await import("@/lib/sheets.server");
    await writeSectionColumn(
      data.section,
      "F",
      data.updates.map((u) => ({ row: u.row, quantity: u.quantity })),
    );
    return { ok: true, updated: data.updates.length };
  });

// ============================== LIVE SHEET ORDERS (MANUAL ENTRY & PRINT SHEET) ==============================

export type LiveSheetCustomerOrder = {
  id: string | null;
  slug: string;
  name: string;
  driver: string;
  sortOrder: number;
  totalQuantity: number;
  comment: string;
  rows: Array<{
    sheetRow: number;
    productId: string | null;
    productName: string;
    quantity: number;
    lateQuantity: number;
  }>;
  lastOrder: {
    forDate: string;
    totalItems: number;
    items: Array<{ productName: string; productId: string | null; quantity: number }>;
  } | null;
};

export type PersistedPrintedCustomerSnapshot = {
  printedAt: string;
  totalQuantity: number;
  items: Record<string, number>;
};

export type PersistedPrintSheetState = {
  updatedAt: string;
  /** LEGACY (pre date-scoping) flat snapshots — kept only for migration. */
  printedSnapshots: Record<string, PersistedPrintedCustomerSnapshot>;
  /**
   * Date-scoped snapshots: per DELIVERY date, which customers were printed.
   * This is what the app uses — a new delivery day always starts fresh, so a
   * customer ordering the same quantity as yesterday is never wrongly hidden.
   */
  printedByDate: Record<string, Record<string, PersistedPrintedCustomerSnapshot>>;
  customModes: Record<string, "items" | "total_only" | "hidden">;
  removedProducts?: Record<string, string[]>; // normCustomerKey -> list of norm product names removed from print
};

const PRINT_STATE_SLUG = "__print_sheet_state_v2__";

async function readServerPrintSheetState(): Promise<PersistedPrintSheetState> {
  let state: PersistedPrintSheetState = {
    updatedAt: new Date().toISOString(),
    printedSnapshots: {},
    printedByDate: {},
    customModes: {},
    removedProducts: {},
  };
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin
      .from("sheet_groups")
      .select("name")
      .eq("slug", PRINT_STATE_SLUG)
      .maybeSingle();
    if (data?.name) {
      const parsed = JSON.parse(data.name) as Partial<PersistedPrintSheetState>;
      state = {
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        printedSnapshots: parsed.printedSnapshots ?? {},
        printedByDate: parsed.printedByDate ?? {},
        customModes: parsed.customModes ?? {},
        removedProducts: parsed.removedProducts ?? {},
      };
    }
  } catch {
    // non-fatal
  }
  // One-time migration: move the old undated snapshots into the bucket for
  // the CURRENT live delivery date, then persist the migrated shape. From
  // here on every delivery day starts unprinted.
  if (Object.keys(state.printedByDate).length === 0 && Object.keys(state.printedSnapshots).length > 0) {
    state.printedByDate = { [tomorrowISO()]: state.printedSnapshots };
    state.updatedAt = new Date().toISOString();
    try {
      await writeServerPrintSheetState(state);
    } catch {
      // non-fatal — next read retries the migration
    }
  }
  return state;
}

async function writeServerPrintSheetState(state: PersistedPrintSheetState): Promise<void> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const payload = JSON.stringify(state);
    const { data: existing } = await supabaseAdmin
      .from("sheet_groups")
      .select("id")
      .eq("slug", PRINT_STATE_SLUG)
      .maybeSingle();
    if (existing?.id) {
      await supabaseAdmin
        .from("sheet_groups")
        .update({ name: payload })
        .eq("id", existing.id);
    } else {
      await supabaseAdmin
        .from("sheet_groups")
        .insert({ slug: PRINT_STATE_SLUG, name: payload });
    }
  } catch {
    // non-fatal
  }
}

// ============================== CUSTOMER INVOICE TYPES ==============================
// Which customers get a PRINTED invoice (🖨️) vs a hand-WRITTEN one (✍️).
// Stored as a JSON map { [slug]: "printer" | "written" } in sheet_groups —
// exactly the same pattern as the print-sheet state, so no DB migration is
// needed and it survives refreshes / devices.
const INVOICE_TYPES_SLUG = "__customer_invoice_types__";

export type CustomerInvoiceType = "printer" | "written";

async function readServerInvoiceTypes(): Promise<Record<string, CustomerInvoiceType>> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin
      .from("sheet_groups")
      .select("name")
      .eq("slug", INVOICE_TYPES_SLUG)
      .maybeSingle();
    if (data?.name) {
      const parsed = JSON.parse(data.name) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        const clean: Record<string, CustomerInvoiceType> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (v === "printer" || v === "written") clean[k] = v;
        }
        return clean;
      }
    }
  } catch {
    // non-fatal
  }
  return {};
}

async function writeServerInvoiceTypes(map: Record<string, CustomerInvoiceType>): Promise<void> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const payload = JSON.stringify(map);
  const { data: existing } = await supabaseAdmin
    .from("sheet_groups")
    .select("id")
    .eq("slug", INVOICE_TYPES_SLUG)
    .maybeSingle();
  if (existing?.id) {
    await supabaseAdmin.from("sheet_groups").update({ name: payload }).eq("id", existing.id);
  } else {
    await supabaseAdmin.from("sheet_groups").insert({ slug: INVOICE_TYPES_SLUG, name: payload });
  }
}

export const getCustomerInvoiceTypes = createServerFn({ method: "GET" }).handler(async () => {
  return readServerInvoiceTypes();
});

export const setCustomerInvoiceType = createServerFn({ method: "POST" })
  .validator((d) =>
    z
      .object({
        slug: z.string().min(1),
        invoiceType: z.enum(["printer", "written"]).nullable(),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    const current = await readServerInvoiceTypes();
    if (data.invoiceType === null) delete current[data.slug];
    else current[data.slug] = data.invoiceType;
    await writeServerInvoiceTypes(current);
    return current;
  });

// ============================== PRODUCTION LIST STATE ==============================
// Snapshots of the per-product totals at the moment each Production list
// (Freezer / Bakery) was printed, keyed by delivery date. Lets the lists show
// QUANTITY = new since your last print, and SUBTOTAL = full current total.
// Same sheet_groups JSON pattern as the print-sheet state / invoice types.
const FREEZER_STATE_SLUG = "__freezer_list_state_v1__";

export type ProductionListSnapshots = {
  freezer: Record<string, number>;
  bakery: Record<string, number>;
  kota: Record<string, number>;
};

export type PersistedFreezerListState = {
  updatedAt: string;
  printedByDate: Record<string, ProductionListSnapshots>;
};

// The very first deployed shape stored a FLAT Record<productName, number>
// (freezer only). Migrate those entries to the per-list shape.
function normalizeSnapshots(raw: unknown): ProductionListSnapshots {
  const pick = (x: unknown) => {
    const out: Record<string, number> = {};
    if (x && typeof x === "object") {
      for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
        if (typeof v === "number") out[k] = v;
      }
    }
    return out;
  };
  if (raw && typeof raw === "object" && !("freezer" in raw) && !("bakery" in raw)) {
    return { freezer: pick(raw), bakery: {}, kota: {} };
  }
  const obj = (raw ?? {}) as { freezer?: unknown; bakery?: unknown; kota?: unknown };
  return { freezer: pick(obj.freezer), bakery: pick(obj.bakery), kota: pick(obj.kota) };
}

async function readServerFreezerListState(): Promise<PersistedFreezerListState> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin
      .from("sheet_groups")
      .select("name")
      .eq("slug", FREEZER_STATE_SLUG)
      .maybeSingle();
    if (data?.name) {
      const parsed = JSON.parse(data.name) as Partial<PersistedFreezerListState> & {
        printedByDate?: Record<string, unknown>;
      };
      const printedByDate: Record<string, ProductionListSnapshots> = {};
      for (const [date, entry] of Object.entries(parsed.printedByDate ?? {})) {
        printedByDate[date] = normalizeSnapshots(entry);
      }
      return {
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        printedByDate,
      };
    }
  } catch {
    // non-fatal
  }
  return { updatedAt: new Date().toISOString(), printedByDate: {} };
}

async function writeServerFreezerListState(state: PersistedFreezerListState): Promise<void> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const payload = JSON.stringify(state);
  const { data: existing } = await supabaseAdmin
    .from("sheet_groups")
    .select("id")
    .eq("slug", FREEZER_STATE_SLUG)
    .maybeSingle();
  if (existing?.id) {
    await supabaseAdmin.from("sheet_groups").update({ name: payload }).eq("id", existing.id);
  } else {
    await supabaseAdmin.from("sheet_groups").insert({ slug: FREEZER_STATE_SLUG, name: payload });
  }
}

export const getFreezerListState = createServerFn({ method: "GET" }).handler(async () => {
  return readServerFreezerListState();
});

export const saveFreezerListState = createServerFn({ method: "POST" })
  .validator((d) =>
    z
      .object({
        forDate: z.string().min(1),
        list: z.enum(["freezer", "bakery", "kota"]),
        printedTotals: z.record(z.string(), z.number()),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    const current = await readServerFreezerListState();
    const prev = current.printedByDate[data.forDate] ?? { freezer: {}, bakery: {}, kota: {} };
    current.printedByDate[data.forDate] = {
      ...prev,
      [data.list]: data.printedTotals,
    };
    current.updatedAt = new Date().toISOString();
    await writeServerFreezerListState(current);
    return current;
  });

type ArchivedDateCustomerOrder = {
  name: string;
  slug: string;
  driver: string;
  sortOrder: number;
  comment: string;
  totalQuantity: number;
  items: Array<{ productName: string; quantity: number; lateQuantity?: number }>;
};

function archiveSlugForDate(forDate: string): string {
  return `__sheet_archive_${forDate}__`;
}

async function readSheetArchiveForDate(
  forDate: string,
): Promise<Record<string, ArchivedDateCustomerOrder>> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin
      .from("sheet_groups")
      .select("name")
      .eq("slug", archiveSlugForDate(forDate))
      .maybeSingle();
    if (data?.name) {
      return JSON.parse(data.name) as Record<string, ArchivedDateCustomerOrder>;
    }
  } catch {
    // non-fatal
  }
  return {};
}

async function writeSheetArchiveForDate(
  forDate: string,
  archive: Record<string, ArchivedDateCustomerOrder>,
): Promise<void> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const slug = archiveSlugForDate(forDate);
    const payload = JSON.stringify(archive);
    const { data: existing } = await supabaseAdmin
      .from("sheet_groups")
      .select("id")
      .eq("slug", slug)
      .maybeSingle();
    if (existing?.id) {
      await supabaseAdmin.from("sheet_groups").update({ name: payload }).eq("id", existing.id);
    } else {
      await supabaseAdmin.from("sheet_groups").insert({ slug, name: payload });
    }
  } catch {
    // non-fatal
  }
}

// ---------------------------------------------------------------------------
// STALE / CARRIED-OVER ORDERS
// An invoice should exist only when the customer really has an order for THAT
// date: an app order (order_submissions.for_date = date) or an order on the
// sheet. The sheet is sometimes not cleared (no clear on Sundays, a late or
// failed download), so yesterday's rows were being read as today's orders.
// A sheet/archive entry is treated as a leftover when it is IDENTICAL to the
// same customer's entry for the day before AND there is no app order for the
// date. Nothing is deleted by this check — such entries are just not shown.
// ---------------------------------------------------------------------------
function prevDateISO(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

function itemsSignature(items: Array<{ productName: string; quantity: number }>): string {
  return items
    .filter((i) => i.quantity > 0)
    .map((i) => `${i.productName.trim().toLowerCase()}|${Math.round(i.quantity * 1000) / 1000}`)
    .sort()
    .join(";");
}

function isCarryOverEntry(
  cKey: string,
  items: Array<{ productName: string; quantity: number }>,
  prevArchive: Record<string, ArchivedDateCustomerOrder>,
  appKeys: Set<string>,
): boolean {
  if (appKeys.has(cKey)) return false; // a real app order for this date
  const prev = prevArchive[cKey];
  if (!prev || !prev.items?.length) return false;
  const sig = itemsSignature(items);
  return sig !== "" && sig === itemsSignature(prev.items);
}

/** Customers (normalised names) that have an app order with items for `forDate`. */
async function readAppOrderKeysForDate(forDate: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin
      .from("order_submissions")
      .select("customer:customers(name)")
      .eq("for_date", forDate)
      .gt("total_items", 0);
    for (const s of data ?? []) {
      const n = (s as any).customer?.name;
      if (n) out.add(normCustomerKey(n));
    }
  } catch {
    // non-fatal
  }
  return out;
}

/**
 * Copies entries into `__sheet_archive_backup_<date>__` (merged with anything
 * already there) BEFORE they are removed from the live archive. Returns false
 * if the backup could not be saved, in which case nothing may be removed.
 */
async function backupRemovedArchiveEntries(
  forDate: string,
  removed: Record<string, ArchivedDateCustomerOrder>,
): Promise<boolean> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const backupSlug = `__sheet_archive_backup_${forDate}__`;
    const { data: old } = await supabaseAdmin
      .from("sheet_groups")
      .select("id, name")
      .eq("slug", backupSlug)
      .maybeSingle();
    let backup: Record<string, ArchivedDateCustomerOrder> = {};
    try {
      backup = old?.name ? JSON.parse(old.name) : {};
    } catch {
      backup = {};
    }
    Object.assign(backup, removed);
    if (old?.id) {
      const { error } = await supabaseAdmin
        .from("sheet_groups")
        .update({ name: JSON.stringify(backup) })
        .eq("id", old.id);
      return !error;
    }
    const { error } = await supabaseAdmin
      .from("sheet_groups")
      .insert({ slug: backupSlug, name: JSON.stringify(backup) });
    return !error;
  } catch {
    return false;
  }
}

/**
 * ONE-OFF CLEAN-UP (verified with the owner): the saved list for 2026-11-25 was
 * polluted at 00:21 on 24 Nov, when the live sheet still held TUESDAY's orders
 * but was archived as "tomorrow" (Wednesday). These customers have NO order for
 * 25 Nov in the app and NONE on the sheet. They are removed from that date's
 * saved list; a backup copy is kept in `__sheet_archive_backup_<date>__`.
 * Safety: an entry is only removed if there is no submission for that date.
 */
const STALE_ARCHIVE_PURGE: Record<string, string[]> = {
  "2026-11-25": [
    "ecoestatebrian", "excel", "holyfamily", "lesedi", "newstop", "nossacassafourways",
    "ophirtonhotel", "patrick", "puma", "sasol", "shaft22", "thabajustdarling", "verney",
  ],
};

async function purgeStaleArchiveEntries(forDate: string): Promise<void> {
  const keys = STALE_ARCHIVE_PURGE[forDate];
  if (!keys) return;
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const archive = await readSheetArchiveForDate(forDate);
    const present = keys.filter((k) => archive[k]);
    if (!present.length) return;

    // Never remove anybody who really has an app order for that date.
    const { data: subs } = await supabaseAdmin
      .from("order_submissions")
      .select("customer:customers(name)")
      .eq("for_date", forDate)
      .gt("total_items", 0);
    const hasOrder = new Set(
      (subs ?? []).map((s: any) => normCustomerKey(s.customer?.name ?? "")).filter(Boolean),
    );
    const toRemove = present.filter((k) => !hasOrder.has(k));
    if (!toRemove.length) return;

    // Backup first (merge with any earlier backup so nothing is lost).
    const backupSlug = `__sheet_archive_backup_${forDate}__`;
    const { data: oldBackup } = await supabaseAdmin
      .from("sheet_groups")
      .select("id, name")
      .eq("slug", backupSlug)
      .maybeSingle();
    let backup: Record<string, ArchivedDateCustomerOrder> = {};
    try {
      backup = oldBackup?.name ? JSON.parse(oldBackup.name) : {};
    } catch {
      backup = {};
    }
    for (const k of toRemove) backup[k] = archive[k];
    if (oldBackup?.id) {
      const { error } = await supabaseAdmin
        .from("sheet_groups")
        .update({ name: JSON.stringify(backup) })
        .eq("id", oldBackup.id);
      if (error) return; // no backup -> do not delete
    } else {
      const { error } = await supabaseAdmin
        .from("sheet_groups")
        .insert({ slug: backupSlug, name: JSON.stringify(backup) });
      if (error) return; // no backup -> do not delete
    }

    for (const k of toRemove) delete archive[k];
    await writeSheetArchiveForDate(forDate, archive);
  } catch {
    // non-fatal: the list simply stays as it was
  }
}

export const savePrintSheetState = createServerFn({ method: "POST" })
  .validator((d: {
    forDate?: string;
    printedSnapshots?: Record<string, PersistedPrintedCustomerSnapshot>;
    customModes?: Record<string, "items" | "total_only" | "hidden">;
    removedProducts?: Record<string, string[]>;
  }) =>
    z
      .object({
        forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        printedSnapshots: z
          .record(
            z.string(),
            z.object({
              printedAt: z.string(),
              totalQuantity: z.number(),
              items: z.record(z.string(), z.number()),
            }),
          )
          .optional(),
        customModes: z.record(z.string(), z.enum(["items", "total_only", "hidden"])).optional(),
        removedProducts: z.record(z.string(), z.array(z.string())).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    const current = await readServerPrintSheetState();
    let printedByDate = current.printedByDate;
    if (data.printedSnapshots && data.forDate) {
      printedByDate = {
        ...current.printedByDate,
        [data.forDate]: data.printedSnapshots,
      };
    }
    const next: PersistedPrintSheetState = {
      updatedAt: new Date().toISOString(),
      printedSnapshots: current.printedSnapshots, // legacy — no longer written flat
      printedByDate,
      customModes: data.customModes ?? current.customModes,
      removedProducts: data.removedProducts ?? current.removedProducts ?? {},
    };
    await writeServerPrintSheetState(next);
    return { ok: true, printState: next };
  });

export const getLiveSheetOrders = createServerFn({ method: "GET" }).handler(async () => {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const {
    readLiveCustomerOrderSheet,
    getActiveSheetLabel,
    getActiveSheetUrl,
    liveSheetForDateISO,
    liveSheetIsAuthoritative,
  } = await import("@/lib/sheets.server");

  // The date the LIVE sheet really holds (still today's orders until the daily
  // clear runs — NOT automatically "tomorrow" after midnight).
  const activeForDate = liveSheetForDateISO();
  const currentTodayDate = todayISO();

  const [
    sheetRows,
    { data: dbCustomers },
    { data: dbProducts },
    { data: recentSubs },
    serverPrintState,
    existingArchive,
    prevArchive,
    appKeys,
  ] = await Promise.all([
    readLiveCustomerOrderSheet(),
    supabaseAdmin.from("customers").select("id, slug, name, driver, sort_order"),
    supabaseAdmin.from("products").select("id, name"),
    supabaseAdmin
      .from("order_submissions")
      .select("customer_id, for_date, total_items, created_at, order_type, message, items:order_submission_items(product_id, product_name, quantity)")
      .gt("total_items", 0)
      .order("created_at", { ascending: false })
      .limit(600),
    readServerPrintSheetState(),
    readSheetArchiveForDate(activeForDate),
    readSheetArchiveForDate(prevDateISO(activeForDate)),
    readAppOrderKeysForDate(activeForDate),
  ]);

  const customerByKey = new Map<
    string,
    { id: string; slug: string; name: string; driver: string | null; sort_order: number }
  >();
  for (const c of dbCustomers ?? []) {
    const k = normCustomerKey(c.name);
    if (!customerByKey.has(k) || !c.slug.endsWith("-2")) {
      customerByKey.set(k, c);
    }
  }

  const productIdByName = new Map<string, string>();
  for (const p of dbProducts ?? []) {
    productIdByName.set(p.name.trim().toLowerCase(), p.id);
  }

  const lastOrderByCustomerId = new Map<
    string,
    {
      forDate: string;
      totalItems: number;
      items: Array<{ productName: string; productId: string | null; quantity: number }>;
    }
  >();
  for (const s of recentSubs ?? []) {
    if (!s.customer_id || lastOrderByCustomerId.has(s.customer_id)) continue;
    lastOrderByCustomerId.set(s.customer_id, {
      forDate: s.for_date,
      totalItems: s.total_items,
      items: ((s as any).items ?? []).map((it: any) => ({
        productName: it.product_name,
        productId: it.product_id ?? null,
        quantity: it.quantity,
      })),
    });
  }

  const byCustomerKey = new Map<string, LiveSheetCustomerOrder>();
  let orderCounter = 0;

  for (const r of sheetRows) {
    const cKey = normCustomerKey(r.customerName);
    let entry = byCustomerKey.get(cKey);
    if (!entry) {
      orderCounter += 1;
      const dbCust = customerByKey.get(cKey);
      entry = {
        id: dbCust?.id ?? null,
        slug: dbCust?.slug ?? slugify(r.customerName),
        name: dbCust?.name ?? r.customerName,
        driver: r.driver || dbCust?.driver || "Collection",
        sortOrder: orderCounter,
        totalQuantity: 0,
        comment: "",
        rows: [],
        lastOrder: dbCust?.id ? lastOrderByCustomerId.get(dbCust.id) ?? null : null,
      };
      byCustomerKey.set(cKey, entry);
    }
    if (!entry.driver && r.driver) entry.driver = r.driver;
    if (!entry.comment && r.comment) entry.comment = r.comment;
    entry.totalQuantity = Math.round((entry.totalQuantity + r.quantity) * 1000) / 1000;
    entry.rows.push({
      sheetRow: r.row,
      productId: productIdByName.get(r.productName.toLowerCase()) ?? null,
      productName: r.productName,
      quantity: r.quantity,
      lateQuantity: r.lateQuantity,
    });
  }

  // Leftovers from the day before: identical to yesterday's entry and no app
  // order for this date -> not today's order. Hide them (and keep them out of
  // the archive).
  const hiddenCarryOver: string[] = [];
  const hiddenKeys = new Set<string>();
  for (const [cKey, entry] of Array.from(byCustomerKey.entries())) {
    if (!(entry.totalQuantity > 0)) continue;
    const posItems = entry.rows
      .filter((r) => r.quantity > 0)
      .map((r) => ({ productName: r.productName, quantity: r.quantity }));
    if (isCarryOverEntry(cKey, posItems, prevArchive, appKeys)) {
      hiddenCarryOver.push(entry.name);
      hiddenKeys.add(cKey);
      byCustomerKey.delete(cKey);
    }
  }

  // Automatically back up every active order on the live sheet into the
  // delivery-date archive (__sheet_archive_<activeForDate>__) in Supabase so
  // when the Google Sheet later clears for the next day, that day's orders
  // remain saved and printable!
  let archiveChanged = false;
  const nextArchive: Record<string, ArchivedDateCustomerOrder> = { ...existingArchive };

  // Keep the saved list in step with the sheet: drop entries that were saved
  // earlier but are no longer an order for this date — (a) leftovers from the
  // day before, (b) orders removed from the sheet while the sheet is the live,
  // complete list (never during the daily clear window, never if the sheet is
  // entirely empty) — unless the customer has an app order for the date.
  // Removed entries are backed up first.
  {
    const activeNow = new Set(
      Array.from(byCustomerKey.entries())
        .filter(([, e]) => e.totalQuantity > 0)
        .map(([k]) => k),
    );
    const toRemove: string[] = [];
    for (const k of Object.keys(nextArchive)) {
      if (appKeys.has(k)) continue;
      if (hiddenKeys.has(k)) {
        toRemove.push(k);
      } else if (liveSheetIsAuthoritative() && activeNow.size > 0 && !activeNow.has(k)) {
        toRemove.push(k);
      }
    }
    if (toRemove.length) {
      const removed: Record<string, ArchivedDateCustomerOrder> = {};
      for (const k of toRemove) removed[k] = nextArchive[k];
      if (await backupRemovedArchiveEntries(activeForDate, removed)) {
        for (const k of toRemove) delete nextArchive[k];
        archiveChanged = true;
      }
    }
  }

  for (const [cKey, entry] of byCustomerKey.entries()) {
    if (entry.totalQuantity > 0) {
      const positiveItems = entry.rows
        .filter((r) => r.quantity > 0)
        .map((r) => ({
          productName: r.productName,
          quantity: r.quantity,
          lateQuantity: r.lateQuantity,
        }));
      const prev = nextArchive[cKey];
      if (!prev || prev.totalQuantity !== entry.totalQuantity || prev.items.length !== positiveItems.length) {
        nextArchive[cKey] = {
          name: entry.name,
          slug: entry.slug,
          driver: entry.driver,
          sortOrder: entry.sortOrder,
          comment: entry.comment,
          totalQuantity: entry.totalQuantity,
          items: positiveItems,
        };
        archiveChanged = true;
      }
    }
  }
  if (archiveChanged) {
    await writeSheetArchiveForDate(activeForDate, nextArchive);
  }

  return {
    sheetLabel: getActiveSheetLabel(),
    sheetUrl: getActiveSheetUrl(),
    todayDate: currentTodayDate,
    forDate: activeForDate,
    customers: Array.from(byCustomerKey.values()),
    printState: serverPrintState,
    hiddenCarryOver,
  };
});

/**
 * Reconstructs the complete Print Sheet customer orders for ANY delivery date
 * (`forDate`, e.g. Today's Delivery after the Google Sheet has already cleared
 * for tomorrow's orders, or any past/current date).
 * Combines:
 *   1. The saved Google Sheet archive (`__sheet_archive_<forDate>__`) captured
 *      before the sheet cleared.
 *   2. All Supabase `order_submissions` + `order_submission_items` for `for_date = forDate`
 *      (including manual orders, customer link orders, and add-ons).
 *   3. Live Google Sheet quantities if `forDate === tomorrowISO()` and the live
 *      sheet currently has orders.
 */
export const getPrintSheetForDate = createServerFn({ method: "GET" })
  .validator((d: { forDate: string }) =>
    z.object({ forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(d),
  )
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const {
      readLiveCustomerOrderSheet,
      getActiveSheetLabel,
      getActiveSheetUrl,
      liveSheetForDateISO,
      liveSheetIsAuthoritative,
    } = await import("@/lib/sheets.server");

    const targetForDate = data.forDate;
    const isCurrentLiveTarget = targetForDate === liveSheetForDateISO();

    // One-off verified clean-up of stale carried-over entries (see above).
    await purgeStaleArchiveEntries(targetForDate);

    const [
      archive,
      { data: dbCustomers },
      { data: dateSubs },
      liveRows,
      prevArchive,
    ] = await Promise.all([
      readSheetArchiveForDate(targetForDate),
      supabaseAdmin
        .from("customers")
        .select("id, slug, name, driver, sort_order")
        .order("sort_order", { ascending: true }),
      supabaseAdmin
        .from("order_submissions")
        .select(
          "id, customer_id, for_date, total_items, created_at, order_type, message, customer:customers(id, name, slug, driver, sort_order), items:order_submission_items(product_id, product_name, quantity, sheet_row)",
        )
        .eq("for_date", targetForDate)
        .gt("total_items", 0)
        .order("created_at", { ascending: true }),
      isCurrentLiveTarget ? readLiveCustomerOrderSheet() : Promise.resolve([]),
      readSheetArchiveForDate(prevDateISO(targetForDate)),
    ]);

    const customerByKey = new Map<
      string,
      { id: string; slug: string; name: string; driver: string | null; sort_order: number }
    >();
    for (const c of dbCustomers ?? []) {
      const k = normCustomerKey(c.name);
      if (!customerByKey.has(k) || !c.slug.endsWith("-2")) {
        customerByKey.set(k, c);
      }
    }

    const resultMap = new Map<string, LiveSheetCustomerOrder>();

    // 1. Seed from `order_submissions` for `targetForDate` (chronological order:
    //    "new" / "late" / "changed" sets the base items; "added" adds onto them).
    const subsByCustKey = new Map<string, any[]>();
    for (const s of dateSubs ?? []) {
      const cName = (s as any).customer?.name;
      if (!cName) continue;
      const cKey = normCustomerKey(cName);
      const list = subsByCustKey.get(cKey) ?? [];
      list.push(s);
      subsByCustKey.set(cKey, list);
    }

    let orderIdx = 0;
    for (const [cKey, subs] of subsByCustKey.entries()) {
      const dbCust = customerByKey.get(cKey) ?? (subs[0] as any).customer;
      const prodQtyMap = new Map<string, { productName: string; productId: string | null; quantity: number }>();
      let latestComment = "";

      for (let i = 0; i < subs.length; i++) {
        const s = subs[i];
        const isFirst = i === 0;
        const isAddOn = !isFirst && s.order_type === "added";
        if (!isAddOn) {
          prodQtyMap.clear();
        }
        if (s.message) latestComment = s.message;
        for (const it of (s as any).items ?? []) {
          const pName = (it.product_name ?? "").trim();
          if (!pName || (it.quantity ?? 0) <= 0) continue;
          const pKey = pName.toLowerCase();
          const prev = prodQtyMap.get(pKey);
          if (isAddOn && prev) {
            prev.quantity = Math.round((prev.quantity + it.quantity) * 1000) / 1000;
          } else {
            prodQtyMap.set(pKey, {
              productName: pName,
              productId: it.product_id ?? null,
              quantity: it.quantity,
            });
          }
        }
      }

      const rows = Array.from(prodQtyMap.values()).map((it, idx) => ({
        sheetRow: idx + 1,
        productId: it.productId,
        productName: it.productName,
        quantity: it.quantity,
        lateQuantity: 0,
      }));
      const totalQuantity = Math.round(rows.reduce((a, b) => a + b.quantity, 0) * 1000) / 1000;
      if (totalQuantity > 0) {
        orderIdx += 1;
        resultMap.set(cKey, {
          id: dbCust?.id ?? null,
          slug: dbCust?.slug ?? slugify(dbCust?.name ?? cKey),
          name: dbCust?.name ?? cKey,
          driver: dbCust?.driver || "Collection",
          sortOrder: dbCust?.sort_order || orderIdx,
          totalQuantity,
          comment: latestComment,
          rows,
          lastOrder: null,
        });
      }
    }

    // 2. Overlay saved Google Sheet archive (`__sheet_archive_<targetForDate>__`)
    //    which also captures orders typed directly on the Google Sheet before it cleared
    //    and preserves exact decimal quantities.
    const hiddenCarryOver: string[] = [];
    const appKeys = new Set<string>(resultMap.keys());
    // While the live sheet is the complete current list, a saved entry that is
    // no longer on it (order removed) and has no app order is not an order.
    const liveActiveKeys = new Set<string>();
    if (isCurrentLiveTarget) {
      const tot = new Map<string, number>();
      for (const r of liveRows) {
        const k = normCustomerKey(r.customerName);
        tot.set(k, (tot.get(k) ?? 0) + r.quantity);
      }
      for (const [k, v] of tot) if (v > 0) liveActiveKeys.add(k);
    }
    const liveIsComplete =
      isCurrentLiveTarget && liveSheetIsAuthoritative() && liveActiveKeys.size > 0;

    for (const [cKey, arch] of Object.entries(archive)) {
      if (!arch || arch.totalQuantity <= 0) continue;
      if (isCarryOverEntry(cKey, arch.items ?? [], prevArchive, appKeys)) {
        hiddenCarryOver.push(arch.name || cKey);
        continue;
      }
      if (liveIsComplete && !liveActiveKeys.has(cKey) && !appKeys.has(cKey)) continue;
      const dbCust = customerByKey.get(cKey);
      const existing = resultMap.get(cKey);
      // Use whichever has more up-to-date items or if not in submissions yet
      if (!existing || arch.totalQuantity >= existing.totalQuantity) {
        resultMap.set(cKey, {
          id: dbCust?.id ?? existing?.id ?? null,
          slug: arch.slug || dbCust?.slug || existing?.slug || slugify(arch.name),
          name: arch.name || dbCust?.name || existing?.name || cKey,
          driver: arch.driver || dbCust?.driver || existing?.driver || "Collection",
          sortOrder: arch.sortOrder || dbCust?.sort_order || existing?.sortOrder || 999,
          totalQuantity: arch.totalQuantity,
          comment: arch.comment || existing?.comment || "",
          rows: arch.items.map((it, idx) => ({
            sheetRow: idx + 1,
            productId: null,
            productName: it.productName,
            quantity: it.quantity,
            lateQuantity: it.lateQuantity ?? 0,
          })),
          lastOrder: null,
        });
      }
    }

    // 3. If this is the active live target date (`tomorrowISO()`) and the live
    //    sheet currently has non-zero orders for a customer, use the live sheet's
    //    current rows & driver for that customer.
    if (isCurrentLiveTarget && liveRows.length > 0) {
      const liveByCust = new Map<string, LiveSheetCustomerOrder>();
      let cOrder = 0;
      for (const r of liveRows) {
        const cKey = normCustomerKey(r.customerName);
        let entry = liveByCust.get(cKey);
        if (!entry) {
          cOrder += 1;
          const dbCust = customerByKey.get(cKey);
          entry = {
            id: dbCust?.id ?? null,
            slug: dbCust?.slug ?? slugify(r.customerName),
            name: dbCust?.name ?? r.customerName,
            driver: r.driver || dbCust?.driver || "Collection",
            sortOrder: cOrder,
            totalQuantity: 0,
            comment: "",
            rows: [],
            lastOrder: null,
          };
          liveByCust.set(cKey, entry);
        }
        if (!entry.driver && r.driver) entry.driver = r.driver;
        if (!entry.comment && r.comment) entry.comment = r.comment;
        entry.totalQuantity = Math.round((entry.totalQuantity + r.quantity) * 1000) / 1000;
        entry.rows.push({
          sheetRow: r.row,
          productId: null,
          productName: r.productName,
          quantity: r.quantity,
          lateQuantity: r.lateQuantity,
        });
      }

      for (const [cKey, liveEntry] of liveByCust.entries()) {
        if (
          liveEntry.totalQuantity > 0 &&
          isCarryOverEntry(
            cKey,
            liveEntry.rows.map((r) => ({ productName: r.productName, quantity: r.quantity })),
            prevArchive,
            appKeys,
          )
        ) {
          if (!hiddenCarryOver.includes(liveEntry.name)) hiddenCarryOver.push(liveEntry.name);
          continue;
        }
        if (liveEntry.totalQuantity > 0) {
          resultMap.set(cKey, liveEntry);
        } else if (resultMap.has(cKey)) {
          // Keep driver from live sheet if missing
          const saved = resultMap.get(cKey)!;
          if (liveEntry.driver) saved.driver = liveEntry.driver;
        }
      }
    }

    const customers = Array.from(resultMap.values()).sort(
      (a, b) => (a.sortOrder ?? 999) - (b.sortOrder ?? 999) || a.name.localeCompare(b.name),
    );

    return {
      sheetLabel: getActiveSheetLabel(),
      sheetUrl: getActiveSheetUrl(),
      forDate: targetForDate,
      customers,
      hiddenCarryOver,
    };
  });

// ===========================================================================
// SHEET vs APP CHECK (Production / Freezer screen)
// For the delivery date the live sheet currently holds, compares the orders on
// the SHEET with the orders in the APP so only real orders get printed:
//   - leftovers: on the sheet, identical to yesterday's, no app order -> remove
//   - mismatches: the app's order is missing / different on the sheet -> write
// Nothing is changed until the owner taps a fix button; every fix backs up the
// rows it touches first (sheet_groups slug `__sheet_fix_backup_<date>_<ts>__`).
// ===========================================================================
type AppOrderForDate = {
  key: string;
  name: string;
  slug: string;
  driver: string | null;
  items: Array<{ productName: string; productId: string | null; quantity: number }>;
  total: number;
};

async function readAppOrdersForDate(forDate: string): Promise<Map<string, AppOrderForDate>> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("order_submissions")
    .select(
      "id, total_items, created_at, order_type, customer:customers(id, name, slug, driver), items:order_submission_items(product_id, product_name, quantity)",
    )
    .eq("for_date", forDate)
    .gt("total_items", 0)
    .order("created_at", { ascending: true });

  const byCust = new Map<string, any[]>();
  for (const s of data ?? []) {
    const n = (s as any).customer?.name;
    if (!n) continue;
    const k = normCustomerKey(n);
    byCust.set(k, [...(byCust.get(k) ?? []), s]);
  }
  const out = new Map<string, AppOrderForDate>();
  for (const [k, subs] of byCust) {
    const qty = new Map<string, { productName: string; productId: string | null; quantity: number }>();
    for (let i = 0; i < subs.length; i++) {
      const s = subs[i];
      const isAddOn = i > 0 && s.order_type === "added";
      if (!isAddOn) qty.clear();
      for (const it of s.items ?? []) {
        const pName = (it.product_name ?? "").trim();
        if (!pName || (it.quantity ?? 0) <= 0) continue;
        const pk = pName.toLowerCase();
        const prev = qty.get(pk);
        if (isAddOn && prev) prev.quantity = Math.round((prev.quantity + it.quantity) * 1000) / 1000;
        else qty.set(pk, { productName: pName, productId: it.product_id ?? null, quantity: it.quantity });
      }
    }
    const items = Array.from(qty.values());
    const total = Math.round(items.reduce((a, b) => a + b.quantity, 0) * 1000) / 1000;
    if (total > 0) {
      const c = subs[0].customer;
      out.set(k, { key: k, name: c.name, slug: c.slug, driver: c.driver ?? null, items, total });
    }
  }
  return out;
}

function sameQty(a: number, b: number): boolean {
  if (Math.abs(a - b) < 0.0005) return true;
  // The database stores decimals rounded to whole numbers; allow for that.
  const decimal = !Number.isInteger(a) || !Number.isInteger(b);
  return decimal && Math.abs(a - b) < 1;
}

async function analyseSheetVsApp() {
  const { readLiveCustomerOrderSheet, liveSheetForDateISO, liveSheetIsAuthoritative, getActiveSheetLabel } =
    await import("@/lib/sheets.server");
  const forDate = liveSheetForDateISO();
  const [sheetRows, prevArchive, appOrders] = await Promise.all([
    readLiveCustomerOrderSheet(),
    readSheetArchiveForDate(prevDateISO(forDate)),
    readAppOrdersForDate(forDate),
  ]);

  const sheetByKey = new Map<
    string,
    { name: string; rows: number[]; qty: Map<string, number>; items: Array<{ productName: string; quantity: number }>; total: number }
  >();
  for (const r of sheetRows) {
    const k = normCustomerKey(r.customerName);
    let e = sheetByKey.get(k);
    if (!e) {
      e = { name: r.customerName, rows: [], qty: new Map(), items: [], total: 0 };
      sheetByKey.set(k, e);
    }
    e.rows.push(r.row);
    const q = r.quantity + r.lateQuantity;
    if (q > 0) {
      const pk = r.productName.trim().toLowerCase();
      e.qty.set(pk, Math.round(((e.qty.get(pk) ?? 0) + q) * 1000) / 1000);
    }
    if (r.quantity > 0) e.items.push({ productName: r.productName, quantity: r.quantity });
    e.total = Math.round((e.total + r.quantity) * 1000) / 1000;
  }

  const appKeys = new Set(appOrders.keys());
  const leftovers: Array<{ key: string; name: string; total: number }> = [];
  for (const [k, e] of sheetByKey) {
    if (!(e.total > 0)) continue;
    if (isCarryOverEntry(k, e.items, prevArchive, appKeys)) {
      leftovers.push({ key: k, name: e.name, total: e.total });
    }
  }

  const mismatches: Array<{
    key: string;
    name: string;
    kind: "missing" | "different";
    appTotal: number;
    sheetTotal: number;
    diffs: Array<{ product: string; app: number; sheet: number }>;
  }> = [];
  for (const [k, a] of appOrders) {
    const sh = sheetByKey.get(k);
    const sheetQty = sh?.qty ?? new Map<string, number>();
    const appQty = new Map<string, { name: string; q: number }>();
    for (const it of a.items) appQty.set(it.productName.trim().toLowerCase(), { name: it.productName, q: it.quantity });
    const diffs: Array<{ product: string; app: number; sheet: number }> = [];
    for (const [pk, { name, q }] of appQty) {
      const sq = sheetQty.get(pk) ?? 0;
      if (!sameQty(q, sq)) diffs.push({ product: name, app: q, sheet: sq });
    }
    for (const [pk, sq] of sheetQty) {
      if (!appQty.has(pk)) diffs.push({ product: pk.toUpperCase(), app: 0, sheet: sq });
    }
    if (!diffs.length) continue;
    const sheetTotal = Math.round(Array.from(sheetQty.values()).reduce((x, y) => x + y, 0) * 1000) / 1000;
    mismatches.push({
      key: k,
      name: a.name,
      kind: sheetTotal > 0 ? "different" : "missing",
      appTotal: a.total,
      sheetTotal,
      diffs,
    });
  }

  return {
    forDate,
    sheetLabel: getActiveSheetLabel(),
    authoritative: liveSheetIsAuthoritative(),
    leftovers,
    mismatches,
    appOrders,
    sheetByKey,
  };
}

async function saveSheetFixBackup(forDate: string, payload: unknown): Promise<boolean> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from("sheet_groups").insert({
      slug: `__sheet_fix_backup_${forDate}_${Date.now()}__`,
      name: JSON.stringify({ savedAt: new Date().toISOString(), ...(payload as object) }),
    });
    return !error;
  } catch {
    return false;
  }
}

export const getSheetOrderCheck = createServerFn({ method: "GET" }).handler(async () => {
  const a = await analyseSheetVsApp();
  return {
    forDate: a.forDate,
    sheetLabel: a.sheetLabel,
    authoritative: a.authoritative,
    leftovers: a.leftovers,
    mismatches: a.mismatches,
    appOrderCount: a.appOrders.size,
    sheetOrderCount: Array.from(a.sheetByKey.values()).filter((e) => e.total > 0).length,
    checkedAt: new Date().toISOString(),
  };
});

const SheetFixInput = z.object({
  forDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  keys: z.array(z.string().min(1)).min(1).max(200),
});

/** Remove leftover orders (no order for this date) from the sheet, after a backup. */
export const removeLeftoversFromSheet = createServerFn({ method: "POST" })
  .validator((d) => SheetFixInput.parse(d))
  .handler(async ({ data }) => {
    const sheets = await import("@/lib/sheets.server");
    const a = await analyseSheetVsApp();
    if (a.forDate !== data.forDate) throw new Error("The sheet has moved on to another day — refresh and check again.");
    if (!a.authoritative) throw new Error("The sheet is being cleared right now (5AM download). Try again in a few minutes.");

    const targets = a.leftovers.filter((l) => data.keys.includes(l.key));
    if (!targets.length) return { removed: [] as string[] };

    const allRows = await sheets.readCustomerRows();
    const rowsByKey = new Map<string, number[]>();
    for (let i = 1; i < allRows.length; i++) {
      const k = normCustomerKey(allRows[i]?.[0] ?? "");
      if (targets.some((t) => t.key === k)) rowsByKey.set(k, [...(rowsByKey.get(k) ?? []), i + 1]);
    }
    const allRowNumbers = Array.from(rowsByKey.values()).flat();
    const snapshot = await sheets.readRowsSnapshot(allRowNumbers);
    const saved = await saveSheetFixBackup(a.forDate, {
      action: "remove-leftovers",
      customers: targets.map((t) => t.name),
      rows: snapshot,
    });
    if (!saved) throw new Error("Couldn't save a backup first, so nothing was removed.");

    await sheets.writeOrderQuantities(allRowNumbers.map((row) => ({ row, quantity: 0 })));
    await sheets.clearAddOnColumns(allRowNumbers);
    await sheets.writeCells(
      allRowNumbers.flatMap((row) => [
        { range: `Customer Order Details!J${row}`, value: "" },
        { range: `Customer Order Details!K${row}`, value: "" },
      ]),
    );

    // and out of the saved list for the date (backed up)
    const arch = await readSheetArchiveForDate(a.forDate);
    const removed: Record<string, ArchivedDateCustomerOrder> = {};
    for (const t of targets) if (arch[t.key]) removed[t.key] = arch[t.key];
    if (Object.keys(removed).length && (await backupRemovedArchiveEntries(a.forDate, removed))) {
      for (const k of Object.keys(removed)) delete arch[k];
      await writeSheetArchiveForDate(a.forDate, arch);
    }
    return { removed: targets.map((t) => t.name) };
  });

/** Write the APP's order for the customers onto the sheet (replaces their sheet quantities), after a backup. */
export const writeAppOrdersToSheet = createServerFn({ method: "POST" })
  .validator((d) => SheetFixInput.parse(d))
  .handler(async ({ data }) => {
    const sheets = await import("@/lib/sheets.server");
    const a = await analyseSheetVsApp();
    if (a.forDate !== data.forDate) throw new Error("The sheet has moved on to another day — refresh and check again.");
    if (!a.authoritative) throw new Error("The sheet is being cleared right now (5AM download). Try again in a few minutes.");

    const targets = a.mismatches.filter((m) => data.keys.includes(m.key));
    if (!targets.length) return { written: [] as string[] };

    const allRows = await sheets.readCustomerRows();
    const plans: Array<{ order: AppOrderForDate; rows: number[] }> = [];
    for (const t of targets) {
      const order = a.appOrders.get(t.key);
      if (!order) continue;
      const rows: number[] = [];
      for (let i = 1; i < allRows.length; i++) {
        if (normCustomerKey(allRows[i]?.[0] ?? "") === t.key) rows.push(i + 1);
      }
      plans.push({ order, rows });
    }
    const snapshot = await sheets.readRowsSnapshot(plans.flatMap((p) => p.rows));
    const saved = await saveSheetFixBackup(a.forDate, {
      action: "write-app-orders",
      customers: plans.map((p) => p.order.name),
      rows: snapshot,
    });
    if (!saved) throw new Error("Couldn't save a backup first, so nothing was written.");

    const written: string[] = [];
    for (const { order, rows } of plans) {
      const positive = order.items
        .filter((i) => i.quantity > 0)
        .map((i) => ({ sheetRow: 0, productName: i.productName, productId: i.productId, quantity: i.quantity }));
      if (!positive.length) continue;
      resolveItemsSheetRows(order.name, positive, allRows);
      const plan = sheets.planChangedRows(allRows, rows, positive);
      if (rows.length) {
        await sheets.writeOrderQuantities(rows.map((row) => ({ row, quantity: 0 })), plan.dropped);
        await sheets.clearAddOnColumns(rows);
      }
      for (const item of positive) {
        if (item.sheetRow === 0) {
          item.sheetRow = await sheets.insertCustomerProductRow({
            customerName: order.name,
            productName: item.productName,
            quantity: item.quantity,
            driver: order.driver ?? undefined,
          });
        }
      }
      await sheets.writeOrderQuantities(
        positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        plan.changed(),
      );
      written.push(order.name);
    }
    return { written };
  });

const AdminManualOrderInput = z.object({
  customerName: z.string().min(1),
  slug: z.string().min(1),
  mode: z.enum(["set", "addon", "clear"]),
  items: z.array(SubmitItem),
  comment: z
    .string()
    .optional()
    .default("")
    .transform((v) => v.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim()),
});

export const adminSaveManualOrder = createServerFn({ method: "POST" })
  .validator((d) => AdminManualOrderInput.parse(d))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const {
      readCustomerRows,
      writeOrderQuantities,
      addOnQuantityToRow,
      clearAddOnColumns,
      insertCustomerProductRow,
      writeOrderComment,
      writeCells,
      activeSheetGroupSlug,
      planChangedRows,
    } = await import("@/lib/sheets.server");

    const allRows = await readCustomerRows();
    const targetKey = normCustomerKey(data.customerName);
    const customerRowNumbers: number[] = [];
    for (let i = 1; i < allRows.length; i++) {
      if (normCustomerKey(allRows[i]?.[0] ?? "") === targetKey) {
        customerRowNumbers.push(i + 1);
      }
    }

    const { data: customer } = await supabaseAdmin
      .from("customers")
      .select("id, name, slug, driver")
      .eq("slug", data.slug)
      .maybeSingle();

    const canonicalName = customer?.name ?? data.customerName;

    if (data.mode === "clear") {
      if (customerRowNumbers.length) {
        // Mark only the rows that actually had a quantity as "changed".
        const clearedRows = customerRowNumbers.filter(
          (r) => parseFloat(String(allRows[r - 1]?.[2] ?? "").replace(/,/g, ".").replace(/[^0-9.-]/g, "")) > 0,
        );
        await writeOrderQuantities(customerRowNumbers.map((row) => ({ row, quantity: 0 })), clearedRows);
        await clearAddOnColumns(customerRowNumbers);
        await writeCells(
          customerRowNumbers.flatMap((row) => [
            { range: `Customer Order Details!J${row}`, value: "" },
            { range: `Customer Order Details!K${row}`, value: "" },
          ]),
        );
      }
      // Also remove this customer from the saved archive for tomorrowISO()
      const currentArch = await readSheetArchiveForDate(tomorrowISO());
      if (currentArch[targetKey]) {
        delete currentArch[targetKey];
        await writeSheetArchiveForDate(tomorrowISO(), currentArch);
      }
      return { ok: true, totalItems: 0, mode: "clear" as const };
    }

    const positive = data.items.filter((i) => i.quantity > 0);
    const totalItems = Math.round(positive.reduce((a, b) => a + b.quantity, 0) * 1000) / 1000;
    if (positive.length === 0 || totalItems <= 0) {
      throw new Error("Please enter a quantity for at least 1 product (or use 'Clear Sheet Order' to zero out).");
    }

    resolveItemsSheetRows(canonicalName, positive, allRows);
    const changePlan = planChangedRows(allRows, customerRowNumbers, positive);

    if (data.mode === "set") {
      // First clear all existing quantities and add-on columns for this customer on the sheet
      if (customerRowNumbers.length) {
        await writeOrderQuantities(
          customerRowNumbers.map((row) => ({ row, quantity: 0 })),
          changePlan.dropped, // only rows removed from the order are marked "changed" here
        );
        await clearAddOnColumns(customerRowNumbers);
      }
      for (const item of positive) {
        if (item.sheetRow === 0) {
          item.sheetRow = await insertCustomerProductRow({
            customerName: canonicalName,
            productName: item.productName,
            quantity: item.quantity,
            driver: customer?.driver ?? undefined,
          });
        }
      }
      await writeOrderQuantities(
        positive.map((i) => ({ row: i.sheetRow, quantity: i.quantity })),
        changePlan.changed(), // only rows that HAD a quantity and now differ (new orders are not changes)
      );
    } else {
      // mode === "addon"
      for (const item of positive) {
        if (item.sheetRow === 0) {
          item.sheetRow = await insertCustomerProductRow({
            customerName: canonicalName,
            productName: item.productName,
            quantity: 0,
            driver: customer?.driver ?? undefined,
          });
        }
        await addOnQuantityToRow(item.sheetRow, item.quantity);
      }
    }

    const fullComment = data.comment
      ? data.comment.toLowerCase().startsWith("admin")
        ? data.comment
        : `Admin: ${data.comment}`
      : "Admin (Manual)";

    if (data.comment) {
      await writeOrderComment(
        positive.map((i) => i.sheetRow),
        data.comment,
      );
    }

    if (customer?.id) {
      const targetDate = tomorrowISO();
      const activeGroupId = await groupIdBySlug(activeSheetGroupSlug());
      // Postgres integer columns in order_submissions / order_submission_items
      // require integer values if the DB column is INT; round/ceil safely for DB
      // while the Google Sheet and sheet archive store exact decimals.
      const dbTotalItems = Number.isInteger(totalItems)
        ? totalItems
        : Math.max(1, Math.round(totalItems));
      const toDbQty = (q: number) => (Number.isInteger(q) ? q : Math.max(1, Math.round(q)));

      if (data.mode === "set") {
        // Check if there is already an existing submission for this customer & delivery date.
        // If the most recent one was an Admin manual entry, update it in place so repeated
        // saves while building a manual order don't create duplicate "new" history entries.
        const { data: existingToday } = await supabaseAdmin
          .from("order_submissions")
          .select("id, message")
          .eq("customer_id", customer.id)
          .eq("for_date", targetDate)
          .order("created_at", { ascending: false });

        const latestAdminSub = (existingToday ?? []).find((s) =>
          (s.message ?? "").toLowerCase().startsWith("admin"),
        );

        if (latestAdminSub) {
          await supabaseAdmin
            .from("order_submissions")
            .update({
              total_items: dbTotalItems,
              message: fullComment,
            })
            .eq("id", latestAdminSub.id);
          await supabaseAdmin
            .from("order_submission_items")
            .delete()
            .eq("submission_id", latestAdminSub.id);
          await supabaseAdmin.from("order_submission_items").insert(
            positive.map((i) => ({
              submission_id: latestAdminSub.id,
              product_id: i.productId ?? null,
              product_name: i.productName,
              quantity: toDbQty(i.quantity),
              sheet_row: i.sheetRow,
            })),
          );
          return { ok: true, totalItems, mode: data.mode };
        }

        const hasPriorToday = (existingToday?.length ?? 0) > 0;
        const { data: submission, error: sErr } = await supabaseAdmin
          .from("order_submissions")
          .insert({
            customer_id: customer.id,
            ...(activeGroupId ? { sheet_group_id: activeGroupId } : {}),
            for_date: targetDate,
            total_items: dbTotalItems,
            synced_to_sheet: true,
            order_type: hasPriorToday ? "changed" : "new",
            message: fullComment,
          })
          .select("id")
          .single();
        if (!sErr && submission) {
          await supabaseAdmin.from("order_submission_items").insert(
            positive.map((i) => ({
              submission_id: submission.id,
              product_id: i.productId ?? null,
              product_name: i.productName,
              quantity: toDbQty(i.quantity),
              sheet_row: i.sheetRow,
            })),
          );
        }
      } else {
        // mode === "addon"
        const { data: submission, error: sErr } = await supabaseAdmin
          .from("order_submissions")
          .insert({
            customer_id: customer.id,
            ...(activeGroupId ? { sheet_group_id: activeGroupId } : {}),
            for_date: targetDate,
            total_items: dbTotalItems,
            synced_to_sheet: true,
            order_type: "added",
            message: fullComment,
          })
          .select("id")
          .single();
        if (!sErr && submission) {
          await supabaseAdmin.from("order_submission_items").insert(
            positive.map((i) => ({
              submission_id: submission.id,
              product_id: i.productId ?? null,
              product_name: i.productName,
              quantity: toDbQty(i.quantity),
              sheet_row: i.sheetRow,
            })),
          );
        }
      }
    }

    return { ok: true, totalItems, mode: data.mode };
  });
