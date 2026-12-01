// Server-only helpers for talking to Portugal Bakery Google Sheets
// directly via the Google Sheets API, using a service account.
//
// Two spreadsheets are used, selected based on TOMORROW's delivery day:
//   Mon / Tue / Wed  → MON_WED_SHEET_ID
//   Thu / Fri / Sat  → THU_SAT_SHEET_ID
//   Sunday           → MON_WED_SHEET_ID  (prepares for Monday)
//
// Both spreadsheets share the same tab names, so all read/write helpers
// work against whichever sheet getActiveSheetId() resolves to.

import { google } from "googleapis";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// ============================== TIMEZONE ==============================
// The bakery operates in Africa/Johannesburg (SAST, UTC+2), but this code
// runs as Netlify serverless functions, which default to UTC and have no
// TZ env var set. Using `new Date().getDay()` / `getHours()` directly (as
// this file used to) reads the SERVER's clock, not the bakery's — a ~2hr
// gap that caused two bugs:
//   1. The late-order cutoff effectively fired 2 hours later than
//      intended in real local time.
//   2. Right after local midnight (00:00–01:59 SAST, which is still
//      22:00–23:59 the PREVIOUS day in UTC), "tomorrow" was computed a
//      full day behind reality. At the Wed/Thu and Sat/Sun sheet-group
//      boundaries this routed orders to the WRONG spreadsheet entirely
//      (e.g. very-late-Friday-night orders meant for the Mon–Wed sheet
//      silently landing in the Thu–Sat sheet instead), which is why late
//      orders sometimes never showed up under Mon–Wed.
//
// Fix: derive "now" from the Africa/Johannesburg wall-clock explicitly,
// regardless of what timezone the server process itself is running in.
const BAKERY_TIMEZONE = "Africa/Johannesburg";

/** Returns {year, month, day, hour, minute, weekday} for "now" in the bakery's timezone. */
function nowInBakeryTimezone(): {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: BAKERY_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";
  return {
    year: parseInt(get("year"), 10),
    month: parseInt(get("month"), 10),
    day: parseInt(get("day"), 10),
    hour: parseInt(get("hour") === "24" ? "0" : get("hour"), 10),
    minute: parseInt(get("minute"), 10),
  };
}

/**
 * Day of week (0=Sun..6=Sat) for a given Y/M/D, computed via UTC-anchored
 * Date math so it isn't re-interpreted through the server's own timezone.
 */
function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Minutes since local midnight, right now, in the bakery's timezone. */
export function bakeryMinutesNow(): number {
  const { hour, minute } = nowInBakeryTimezone();
  return hour * 60 + minute;
}

/** Tomorrow's weekday (0=Sun..6=Sat), computed from the bakery's local "today". */
function tomorrowWeekdayInBakeryTimezone(): number {
  const { year, month, day } = nowInBakeryTimezone();
  // Add one calendar day via UTC-anchored math, then re-derive the weekday —
  // this avoids DST/rollover edge cases from hand-rolling day-of-month math.
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
  return weekdayOf(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate());
}

/** Today's date (bakery-local) as YYYY-MM-DD. */
export function todayISOInBakeryTimezone(): string {
  const { year, month, day } = nowInBakeryTimezone();
  const today = new Date(Date.UTC(year, month - 1, day));
  return today.toISOString().slice(0, 10);
}

// ============================ LIVE SHEET DATE ============================
// The order sheet is only cleared by the daily Apps Script download (about
// SHEET_CLEAR_HOUR:00 Johannesburg time). Between midnight and that clear the
// sheet STILL HOLDS TODAY'S orders (placed yesterday), even though the
// calendar already says "tomorrow" is the next date. Treating that content as
// tomorrow's orders is what made yesterday's deliveries (e.g. OPHIRTON HOTEL)
// leak onto the next day's invoices. This works out which delivery date the
// LIVE sheet currently represents.

/** Hour (Johannesburg) the daily download + clear runs. Override with env SHEET_CLEAR_HOUR. */
const SHEET_CLEAR_HOUR = (() => {
  const n = Number(process.env.SHEET_CLEAR_HOUR);
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : 5;
})();
/** Minutes after the clear hour we still allow for the script to finish. */
const SHEET_CLEAR_GRACE_MIN = 30;

function sheetGroupForWeekday(weekday: number): "mon_wed" | "thu_sat" {
  return weekday === 4 || weekday === 5 || weekday === 6 ? "thu_sat" : "mon_wed";
}

/**
 * The delivery date the LIVE (active) sheet holds right now.
 *  - After the daily clear → tomorrow (new orders being collected).
 *  - Between midnight and the clear → TODAY, but only if the active sheet is the
 *    same sheet that holds today's orders (not on the Wed→Thu / Sat→Sun switch,
 *    where the active sheet is the next group's, still empty one).
 */
export function liveSheetForDateISO(): string {
  const { year, month, day, hour, minute } = nowInBakeryTimezone();
  const beforeClear = hour * 60 + minute < SHEET_CLEAR_HOUR * 60 + SHEET_CLEAR_GRACE_MIN;
  if (beforeClear) {
    const todayWd = weekdayOf(year, month, day);
    const sameSheet =
      sheetGroupForWeekday(todayWd) === sheetGroupForWeekday(tomorrowWeekdayInBakeryTimezone());
    if (sameSheet) return todayISOInBakeryTimezone();
  }
  return tomorrowISOInBakeryTimezone();
}

/**
 * True when the live sheet can be trusted as the complete, current list for
 * `liveSheetForDateISO()`: i.e. NOT during the clear window (the hour of the
 * daily download + grace), when the sheet may be blank or half-cleared.
 */
export function liveSheetIsAuthoritative(): boolean {
  const { hour, minute } = nowInBakeryTimezone();
  const mins = hour * 60 + minute;
  return mins < SHEET_CLEAR_HOUR * 60 || mins >= SHEET_CLEAR_HOUR * 60 + SHEET_CLEAR_GRACE_MIN;
}

/** Tomorrow's date (bakery-local) as YYYY-MM-DD. */
export function tomorrowISOInBakeryTimezone(): string {
  const { year, month, day } = nowInBakeryTimezone();
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
  return tomorrow.toISOString().slice(0, 10);
}

// ============================== SHEET IDS ==============================

/** Mon–Wed delivery sheet */
export const MON_WED_SHEET_ID = "137ZxSSgodwcOOUpItZyZplMpwn3QXL8DvdneqQowJ98";

/** Thu–Sat delivery sheet */
export const THU_SAT_SHEET_ID = "1PvpM6Be4xOCa_GqMYEg7-9M1BwcT1kfznwOxLRImEAw";

/**
 * Returns the spreadsheet ID to use for today's orders.
 * Orders entered today are always for TOMORROW's delivery run.
 *
 * Tomorrow's day → sheet:
 *   Monday    (1) → Mon-Wed
 *   Tuesday   (2) → Mon-Wed
 *   Wednesday (3) → Mon-Wed
 *   Thursday  (4) → Thu-Sat
 *   Friday    (5) → Thu-Sat
 *   Saturday  (6) → Thu-Sat
 *   Sunday    (0) → Mon-Wed  (Sunday orders deliver on Monday)
 */
export function getActiveSheetId(): string {
  // getDay()-style: 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat
  const tomorrowDay = tomorrowWeekdayInBakeryTimezone();

  if (tomorrowDay === 4 || tomorrowDay === 5 || tomorrowDay === 6) {
    return THU_SAT_SHEET_ID;
  }
  // Mon(1), Tue(2), Wed(3), Sun(0) → Mon-Wed sheet
  return MON_WED_SHEET_ID;
}

/** Human-readable label for the active sheet, useful for UI / logging. */
export function getActiveSheetLabel(): string {
  const id = getActiveSheetId();
  return id === MON_WED_SHEET_ID ? "Mon–Wed" : "Thu–Sat";
}

/** The Google Sheets URL for the currently active sheet. */
export function getActiveSheetUrl(): string {
  return `https://docs.google.com/spreadsheets/d/${getActiveSheetId()}/edit`;
}

// ============================== SHEET GROUPS ==============================
// The two physical spreadsheets have their OWN row layouts, drivers and
// sort orders. Supabase stores those facts per "sheet group" (see the
// sheet_groups / customer_sheet_assignments migration), so a sync from one
// sheet can never overwrite the other sheet's data.

export type SheetGroupSlug = "mon_tue_wed" | "thu_fri_sat";

/** Map a spreadsheet ID to its sheet group. Unknown IDs return null. */
export function sheetGroupSlugFor(spreadsheetId: string): SheetGroupSlug | null {
  if (spreadsheetId === MON_WED_SHEET_ID) return "mon_tue_wed";
  if (spreadsheetId === THU_SAT_SHEET_ID) return "thu_fri_sat";
  return null;
}

/** The sheet group active for TOMORROW's delivery day (date-based). */
export function activeSheetGroupSlug(): SheetGroupSlug {
  return sheetGroupSlugFor(getActiveSheetId())!;
}

/**
 * Resolve which spreadsheet a sync should read from.
 *
 * `inboundId` is the spreadsheet ID sent by the Apps Script trigger — the
 * sheet that was ACTUALLY edited. Unknown or missing IDs fall back to the
 * date-based active sheet (what the app used to do).
 */
export function resolveSyncSheet(
  inboundId?: string | null,
): { sheetId: string; groupSlug: SheetGroupSlug } {
  if (inboundId) {
    const id = inboundId.trim();
    const slug = sheetGroupSlugFor(id);
    if (slug) return { sheetId: id, groupSlug: slug };
    console.warn(
      `[bakery] Unknown spreadsheetId "${inboundId}" — falling back to the date-based active sheet.`,
    );
  }
  const sheetId = getActiveSheetId();
  return { sheetId, groupSlug: sheetGroupSlugFor(sheetId)! };
}

// ============================== TAB NAMES ==============================

const TAB_CUSTOMERS = "Customer Order Details";
const TAB_PRODUCTS = "Products List";

// Estimates (column G) and stock (column F) both live on these two tabs.
// Freezer and Production have different product lists, so the section
// picked determines both which tab is read and which products show up.
// NOTE: adjust these two strings if your actual tab names differ.
const TAB_FREEZER = "Freezer";
const TAB_PRODUCTION = "Production";

function sectionTabName(section: "Production" | "Freezer") {
  return section === "Freezer" ? TAB_FREEZER : TAB_PRODUCTION;
}

// Column E ("Customer Order Details") holds a Yes/No formula that derives
// its value from other cells in the same row (e.g. whether column C has a
// quantity in it). 0-based column index, used by copyPaste requests below.
const COL_E_INDEX = 4; // A=0, B=1, C=2, D=3, E=4

// ============================== AUTH ==============================

type ServiceAccountKey = {
  client_email: string;
  private_key: string;
};

function loadServiceAccountKey(): ServiceAccountKey {
  const inlineJson = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON;
  if (inlineJson) {
    try {
      return JSON.parse(inlineJson) as ServiceAccountKey;
    } catch {
      throw new Error(
        "GOOGLE_SERVICE_ACCOUNT_KEY_JSON is set but is not valid JSON.",
      );
    }
  }

  const keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH;
  if (!keyPath) {
    throw new Error(
      "Google Sheets is not configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_PATH (path to the service account JSON file) or GOOGLE_SERVICE_ACCOUNT_KEY_JSON (the JSON itself) in your environment.",
    );
  }

  try {
    const raw = readFileSync(resolve(keyPath), "utf-8");
    return JSON.parse(raw) as ServiceAccountKey;
  } catch (err) {
    throw new Error(
      `Failed to read Google service account key at "${keyPath}": ${(err as Error).message}`,
    );
  }
}

function getAuthClient() {
  const key = loadServiceAccountKey();
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: key.client_email,
      private_key: key.private_key,
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return auth.getClient();
}

async function getSheetsClient() {
  const authClient = await getAuthClient();
  return google.sheets({ version: "v4", auth: authClient as any });
}

// ============================== READS ==============================

export async function readCustomerRows(
  sheetId: string = getActiveSheetId(),
): Promise<string[][]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${TAB_CUSTOMERS}!A1:E2000`,
  });
  return (res.data.values as string[][]) ?? [];
}

function parseSheetNumber(raw: unknown): number {
  const s = (raw ?? "")
    .toString()
    .trim()
    .replace(/,/g, ".")
    .replace(/[^0-9.-]/g, "");
  if (!s) return 0;
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

/**
 * Reads columns A..K of "Customer Order Details" on the active (or specified)
 * spreadsheet so Admin Manual Orders and Print Sheet can see live quantities
 * in Column C (including evaluated SUM formulas from add-ons), Drivers in
 * Column D, Comments in Column J, and Late quantities in Column K.
 */
export async function readLiveCustomerOrderSheet(
  sheetId: string = getActiveSheetId(),
): Promise<
  Array<{
    row: number;
    customerName: string;
    productName: string;
    quantity: number;
    driver: string;
    comment: string;
    lateQuantity: number;
  }>
> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${TAB_CUSTOMERS}!A1:K2000`,
  });
  const rows = (res.data.values as string[][]) ?? [];
  const out: Array<{
    row: number;
    customerName: string;
    productName: string;
    quantity: number;
    driver: string;
    comment: string;
    lateQuantity: number;
  }> = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const customerName = (r[0] ?? "").toString().trim();
    const productName = (r[1] ?? "").toString().trim();
    if (!customerName || !productName) continue;
    const quantity = parseSheetNumber(r[2]);
    const driver = (r[3] ?? "").toString().trim();
    const comment = (r[9] ?? "").toString().trim();
    const lateQuantity = parseSheetNumber(r[10]);
    out.push({
      row: i + 1,
      customerName,
      productName,
      quantity: quantity > 0 ? quantity : 0,
      driver,
      comment,
      lateQuantity: lateQuantity > 0 ? lateQuantity : 0,
    });
  }

  return out;
}

export async function readProductRows(
  sheetId: string = getActiveSheetId(),
): Promise<string[][]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${TAB_PRODUCTS}!A1:B2000`,
  });
  return (res.data.values as string[][]) ?? [];
}

export async function readRowFull(row: number): Promise<string[]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: getActiveSheetId(),
    range: `${TAB_CUSTOMERS}!A${row}:Z${row}`,
  });
  const vals = (res.data.values as string[][]) ?? [];
  return vals[0] ?? [];
}

/**
 * Reads the "LOADING SHEET" tab (a pivot: A = Driver, B = Product,
 * C = Sum of Quantity) on the currently-active spreadsheet and returns it
 * grouped by driver. Two layouts exist: the driver name only on the first row
 * of a group followed by blank cells and a "<Driver> Total" row (Mon–Wed), or
 * the driver repeated on every row (Thu–Sat). Both are handled. Row 1-3 are
 * titles / the header.
 */
export async function readLoadingSheet(): Promise<{
  drivers: Array<{
    driver: string;
    items: Array<{ product: string; quantity: number }>;
    sheetTotal: number | null;
  }>;
  sheetGrandTotal: number | null;
}> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: getActiveSheetId(),
    range: "'LOADING SHEET'!A1:C2000",
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const rows = (res.data.values as unknown[][]) ?? [];

  const order: string[] = [];
  const byDriver = new Map<
    string,
    { driver: string; items: Array<{ product: string; quantity: number }>; sheetTotal: number | null }
  >();
  const group = (name: string) => {
    let g = byDriver.get(name.toLowerCase());
    if (!g) {
      g = { driver: name, items: [], sheetTotal: null };
      byDriver.set(name.toLowerCase(), g);
      order.push(name.toLowerCase());
    }
    return g;
  };

  let grand: number | null = null;
  let cur: ReturnType<typeof group> | null = null;
  for (let i = 3; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const a = String(r[0] ?? "").trim();
    const b = String(r[1] ?? "").trim();
    const hasC = r[2] !== undefined && r[2] !== "";
    const c = parseSheetNumber(r[2]);

    if (/^total$/i.test(a)) {
      if (hasC) grand = c;
      continue;
    }
    const tm = a.match(/^(.*\S)\s+Total$/i);
    if (tm && !b) {
      if (hasC) group(tm[1]).sheetTotal = c;
      cur = null;
      continue;
    }
    if (a) cur = group(a);
    if (!b) continue;
    if (!cur) cur = group("(no driver)");
    cur.items.push({ product: b, quantity: c });
  }
  return {
    drivers: order.map((k) => byDriver.get(k)!).filter((g) => g.items.length > 0),
    sheetGrandTotal: grand,
  };
}

/**
 * Raw copy of whole rows (A..Z, formulas kept) of "Customer Order Details" on
 * the active sheet — used to back rows up before the app changes them.
 */
export async function readRowsSnapshot(
  rows: number[],
): Promise<Array<{ row: number; values: string[] }>> {
  if (!rows.length) return [];
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: getActiveSheetId(),
    ranges: rows.map((r) => `${TAB_CUSTOMERS}!A${r}:Z${r}`),
    valueRenderOption: "FORMULA",
  });
  return (res.data.valueRanges ?? []).map((vr, i) => ({
    row: rows[i],
    values: ((vr.values?.[0] as unknown[]) ?? []).map((v) => String(v ?? "")),
  }));
}

/**
 * Reads the Freezer or Production tab on the currently-active (day-based)
 * spreadsheet. Column A = product name, column F = stock quantity,
 * column G = estimate quantity. Row 1 is treated as a header row.
 */
export async function readSectionRows(
  section: "Production" | "Freezer",
): Promise<Array<{ row: number; name: string; stock: number; estimate: number }>> {
  const sheets = await getSheetsClient();
  const tab = sectionTabName(section);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: getActiveSheetId(),
    range: `${tab}!A1:G2000`,
  });
  const rows = (res.data.values as string[][]) ?? [];

  const out: Array<{ row: number; name: string; stock: number; estimate: number }> = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const name = (r[0] ?? "").trim();
    if (!name) continue;
    const stock = parseSheetNumber(r[5]); // column F
    const estimate = parseSheetNumber(r[6]); // column G
    out.push({
      row: i + 1, // 1-based sheet row
      name,
      stock: Number.isFinite(stock) ? stock : 0,
      estimate: Number.isFinite(estimate) ? estimate : 0,
    });
  }
  return out;
}

/**
 * Production + Freezer print lists. Read straight from the sheet's own
 * summary tabs on the currently-active spreadsheet:
 *   - Production list: "COMBINED SUBTOTALS"  (A = PRODUCT, B = SUBTOTAL)
 *   - Freezer list:    "FREEZER"             (A = PRODUCT NAME FOR FREEZER,
 *                                             C = SUBTOTAL — nothing else)
 * Row 1 is the header. Nothing is calculated by the app: the numbers are
 * exactly what the sheet shows. Rows with the same product name are added up.
 */
export async function readProductionAndFreezerLists(): Promise<{
  production: Array<{ name: string; subtotal: number }>;
  freezer: Array<{ name: string; subtotal: number }>;
}> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: getActiveSheetId(),
    ranges: ["'COMBINED SUBTOTALS'!A2:B1000", "'FREEZER'!A2:C2000"],
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const [prodRes, frzRes] = res.data.valueRanges ?? [];

  const collect = (values: unknown[][] | null | undefined, qtyCol: number) => {
    const order: string[] = [];
    const map = new Map<string, { name: string; subtotal: number }>();
    for (const r of values ?? []) {
      const name = String(r?.[0] ?? "").trim();
      if (!name) continue;
      const n = parseSheetNumber(r?.[qtyCol]);
      const key = name.toLowerCase();
      const hit = map.get(key);
      if (hit) {
        hit.subtotal = Math.round((hit.subtotal + n) * 1000) / 1000;
      } else {
        map.set(key, { name, subtotal: n });
        order.push(key);
      }
    }
    return order.map((k) => map.get(k)!);
  };

  return {
    production: collect(prodRes?.values as unknown[][] | undefined, 1), // B
    freezer: collect(frzRes?.values as unknown[][] | undefined, 2), // C
  };
}

/**
 * Reads the Data Validation rule attached to column D ("Driver") of
 * "Customer Order Details" on the currently-active spreadsheet, and
 * returns its dropdown list of allowed values (if the column uses a
 * "list of items" validation rule, which is how the sheet's driver
 * dropdown is normally configured).
 *
 * This exists so a driver added to the sheet's dropdown shows up in the
 * app immediately — even before any customer has actually been assigned
 * to that driver yet. Scanning column D's *values* (see below) can only
 * ever surface drivers that are already in use somewhere, which silently
 * hides brand-new options until the chicken-and-egg problem is solved by
 * hand. Different rows can technically carry different validation rules
 * (e.g. if the dropdown was extended partway down the sheet), so this
 * checks every row's rule and unions all the values found, rather than
 * assuming row 2's rule speaks for the whole column.
 *
 * Returns an empty array (never throws) if there's no validation rule to
 * read, or if the API call fails for any reason — callers should treat
 * this as a best-effort enhancement on top of the values actually in use.
 */
async function readDriverDropdownOptions(): Promise<string[]> {
  try {
    const sheets = await getSheetsClient();
    const res = await sheets.spreadsheets.get({
      spreadsheetId: getActiveSheetId(),
      ranges: [`${TAB_CUSTOMERS}!D2:D2000`],
      fields: "sheets.data.rowData.values.dataValidation",
    });
    const rowData = res.data.sheets?.[0]?.data?.[0]?.rowData ?? [];
    const found = new Set<string>();
    for (const row of rowData) {
      const condition = row.values?.[0]?.dataValidation?.condition;
      if (condition?.type !== "ONE_OF_LIST") continue;
      for (const v of condition.values ?? []) {
        const val = (v.userEnteredValue ?? "").trim();
        if (val) found.add(val);
      }
    }
    return Array.from(found);
  } catch {
    // Non-fatal — e.g. insufficient API scope, or no validation rule set.
    // Callers fall back to whatever driver names are actually in use.
    return [];
  }
}

/**
 * Reads column A (customer) and column D (driver) of "Customer Order
 * Details" on the ACTIVE (day-based) spreadsheet, grouped by customer.
 * A customer typically has many rows (one per product); this collapses
 * them down to one entry per customer plus the full list of sheet rows
 * that belong to them, so a driver change can be written to every row.
 *
 * driverOptions is the distinct, sorted list of driver names available to
 * pick from: every value currently in use in column D, UNIONED with the
 * sheet's own dropdown list (from column D's Data Validation rule, see
 * readDriverDropdownOptions). Using values-in-use alone would hide any
 * driver added to the sheet's dropdown until someone has already been
 * assigned to them — this makes sure newly added drivers show up in the
 * app right away, matching what's actually selectable in the sheet.
 */
export async function readDriverAssignments(): Promise<{
  customers: Array<{ name: string; driver: string; rows: number[] }>;
  driverOptions: string[];
}> {
  const all = await readCustomerRows();
  const byName = new Map<string, { driver: string; rows: number[] }>();
  const driverSet = new Set<string>();

  for (let i = 1; i < all.length; i++) {
    const r = all[i] ?? [];
    const name = (r[0] ?? "").trim();
    if (!name) continue;
    const driver = (r[3] ?? "").toString().trim(); // column D
    if (driver) driverSet.add(driver);

    const entry = byName.get(name);
    if (entry) {
      entry.rows.push(i + 1); // 1-based sheet row
    } else {
      byName.set(name, { driver, rows: [i + 1] });
    }
  }

  // Union in the sheet's own dropdown list so newly-added drivers show up
  // even before anyone has been assigned to them.
  const dropdownOptions = await readDriverDropdownOptions();
  for (const d of dropdownOptions) driverSet.add(d);

  const customers = Array.from(byName.entries())
    .map(([name, v]) => ({ name, driver: v.driver, rows: v.rows }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const driverOptions = Array.from(driverSet).sort((a, b) => a.localeCompare(b));

  return { customers, driverOptions };
}

// ============================== WRITES ==============================

// ============================== "CHANGED" STAMPS ==============================
// When a PERSON changes an existing value in A:K, the Apps Script marks the row
// in L ("changed") and M (date/time). Google does not fire that trigger for the
// app's own writes, so the app writes the same marker itself, in the SAME API
// call as the data (no extra round-trip). SAME RULE AS THE SHEET: a brand-new
// order is NOT a change; only a row that already HAD a quantity and then got
// changed (or removed) is marked. If Google ever rejects it because of the
// L:N protection, the data is re-sent WITHOUT the marker so a save never fails.

const CHANGED_TZ = "Africa/Johannesburg";

function changedStampNow(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: CHANGED_TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const g = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  const hh = g("hour") === "24" ? "00" : g("hour");
  return `${g("day")}/${g("month")}/${g("year")} ${hh}:${g("minute")}`;
}

type ValueRangeData = { range: string; values: string[][] };

function stampData(rows: number[]): ValueRangeData[] {
  const unique = Array.from(new Set(rows.filter((r) => Number.isInteger(r) && r > 1)));
  if (!unique.length) return [];
  const stamp = changedStampNow();
  return unique.map((row) => ({
    range: `${TAB_CUSTOMERS}!L${row}:M${row}`,
    values: [["changed", stamp]],
  }));
}

/** values.batchUpdate with optional "changed" markers; falls back to data-only on a protection error. */
async function batchWriteWithStamp(data: ValueRangeData[], stampRows: number[] = []) {
  const sheets = await getSheetsClient();
  const spreadsheetId = getActiveSheetId();
  const stamps = stampData(stampRows);
  const send = (d: ValueRangeData[]) =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: "USER_ENTERED", data: d },
    });
  if (!data.length && !stamps.length) return;
  try {
    await send([...data, ...stamps]);
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    if (stamps.length && /protected|permission|not have|forbidden|403/i.test(msg)) {
      console.warn(
        "[bakery] Could not write the changed markers (L:M) — is the app's service account allowed on the L:N protection? Saving data without them.",
        msg,
      );
      if (data.length) await send(data);
      return;
    }
    throw err;
  }
}

/** Stamp rows as changed without writing any data (e.g. rows whose order was cleared). */
export async function stampChangedRows(rows: number[]) {
  await batchWriteWithStamp([], rows);
}

const parseQtyLoose = (v: unknown): number => {
  const n = parseFloat(String(v ?? "").replace(/,/g, ".").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
};

/**
 * For a "replace this customer's order" save: which rows really changed?
 *  - dropped: rows that had a quantity and are no longer in the order
 *  - changed(): rows that HAD a quantity before and now have a different one (new rows / empty→value are NOT changes)
 * `allRows` is the A:E read taken BEFORE any write (column C = quantity).
 */
export function planChangedRows(
  allRows: string[][],
  customerRowNumbers: number[],
  positive: Array<{ sheetRow: number; quantity: number }>,
) {
  const prev = new Map<number, number>(
    customerRowNumbers.map((r) => [r, parseQtyLoose(allRows[r - 1]?.[2])]),
  );
  const keep = new Set(positive.map((i) => i.sheetRow).filter((r) => r > 0));
  const dropped = customerRowNumbers.filter((r) => (prev.get(r) ?? 0) > 0 && !keep.has(r));
  const changed = () =>
    positive
      .filter((i) => i.sheetRow > 0 && prev.has(i.sheetRow) && (prev.get(i.sheetRow) ?? 0) > 0 && prev.get(i.sheetRow) !== i.quantity)
      .map((i) => i.sheetRow);
  return { dropped, changed, prev };
}

/** Write quantity values into column C of "Customer Order Details" for the given sheet rows. */
export async function writeOrderQuantities(
  entries: Array<{ row: number; quantity: number }>,
  /** Rows to mark "changed" (only rows that already had a quantity). Default: none. */
  stampRows: number[] = [],
) {
  if (!entries.length) return;
  await batchWriteWithStamp(
    entries.map((e) => ({
      range: `${TAB_CUSTOMERS}!C${e.row}`,
      values: [[e.quantity > 0 ? String(e.quantity) : ""]],
    })),
    stampRows,
  );
}

/** Clear column C for given rows (used when starting a new daily order). */
export async function clearOrderQuantities(rows: number[]) {
  if (!rows.length) return;
  await writeOrderQuantities(rows.map((r) => ({ row: r, quantity: 0 })));
}

/**
 * Write quantity values into column K ("Late Orders") of "Customer Order
 * Details" for the given sheet rows. Used for new orders submitted at/after
 * the late cutoff — kept separate from column C on purpose so the main
 * order total isn't affected by late submissions. The "LATE" tab reads this
 * column live via SUMIF formulas, so no extra write is needed to keep
 * per-product totals current.
 */
export async function writeLateOrderQuantities(
  entries: Array<{ row: number; quantity: number }>,
) {
  if (!entries.length) return;
  await batchWriteWithStamp(
    entries.map((e) => ({
      range: `${TAB_CUSTOMERS}!K${e.row}`,
      values: [[e.quantity > 0 ? String(e.quantity) : ""]],
    })),
    [], // a first late quantity is a new order, not a change
  );
}

/**
 * Add a late add-on quantity into column K for a single row, ACCUMULATING on
 * top of whatever is already there rather than overwriting it — a customer
 * can place more than one late add-on in an evening, and each one should add
 * to the running late total for that row instead of clobbering the last one.
 */
export async function addLateOrderQuantityToRow(
  row: number,
  quantity: number,
): Promise<void> {
  if (quantity <= 0) return;
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: getActiveSheetId(),
    range: `${TAB_CUSTOMERS}!K${row}`,
  });
  const currentRaw = (res.data.values?.[0]?.[0] ?? "").toString().trim();
  const current = parseSheetNumber(currentRaw);
  const newTotal = Math.round(((Number.isFinite(current) ? current : 0) + quantity) * 1000) / 1000;
  await writeCells(
    [{ range: `${TAB_CUSTOMERS}!K${row}`, value: String(newTotal) }],
    current > 0 ? [row] : [], // only a change if there already was a late quantity
  );
}

// A clearly-red, still-legible-with-black-text fill (close to Material Red
// 500 / #F44336) used to flag column C cells that include a late quantity.
const LATE_ORDER_RED = { red: 0.96, green: 0.26, blue: 0.21 };

/**
 * Sets (or clears, passing color: null) the background fill on a batch of
 * individual cells in one request. Only touches formatting — the `fields`
 * mask is scoped to backgroundColor alone, so this never overwrites a
 * cell's value or formula (important for column C, which is often a live
 * SUM formula, not a plain number).
 */
async function setCellBackgroundColors(
  cells: Array<{ row: number; col: string }>,
  color: { red: number; green: number; blue: number } | null,
) {
  if (!cells.length) return;
  const sheetId = await getCustomerSheetId();
  const sheets = await getSheetsClient();
  const requests = cells.map(({ row, col }) => {
    const colIndex = col.toUpperCase().charCodeAt(0) - "A".charCodeAt(0);
    return {
      updateCells: {
        range: {
          sheetId,
          startRowIndex: row - 1,
          endRowIndex: row,
          startColumnIndex: colIndex,
          endColumnIndex: colIndex + 1,
        },
        rows: [{ values: [{ userEnteredFormat: { backgroundColor: color ?? { red: 1, green: 1, blue: 1 } } }] }],
        fields: "userEnteredFormat.backgroundColor",
      },
    };
  });
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: getActiveSheetId(),
    requestBody: { requests },
  });
}

/**
 * Late orders now also land in column C (the main quantity total), in
 * addition to column K — so the kitchen sees the real total to prepare
 * without needing to separately check the LATE tab — but the C cell is
 * highlighted red so it's still obvious at a glance which totals include
 * a late addition. Used for brand-new late orders (submitOrder), where C
 * hasn't been written yet today, so this is a plain overwrite exactly
 * like writeOrderQuantities.
 */
export async function writeLateOrderQuantitiesToColumnC(
  entries: Array<{ row: number; quantity: number }>,
) {
  if (!entries.length) return;
  await writeOrderQuantities(entries);
  await setCellBackgroundColors(
    entries.filter((e) => e.quantity > 0).map((e) => ({ row: e.row, col: "C" })),
    LATE_ORDER_RED,
  );
}

/**
 * Late ADD-ON quantity into column C: reuses the same F..Z add-on-column
 * mechanism as addOnQuantityToRow (so it correctly adds on top of
 * whatever's already in C via formula, rather than clobbering an existing
 * on-time order or an earlier add-on that day), then highlights the C cell
 * red the same way writeLateOrderQuantitiesToColumnC does.
 */
export async function addLateQuantityToColumnC(
  row: number,
  quantity: number,
): Promise<void> {
  if (quantity <= 0) return;
  await addOnQuantityToRow(row, quantity);
  await setCellBackgroundColors([{ row, col: "C" }], LATE_ORDER_RED);
}

/** Write arbitrary single-cell values (optionally marking rows "changed" in L:M in the same call). */
export async function writeCells(
  entries: Array<{ range: string; value: string }>,
  stampRows: number[] = [],
) {
  if (!entries.length) return;
  await batchWriteWithStamp(
    entries.map((e) => ({ range: e.range, values: [[e.value]] })),
    stampRows,
  );
}

/**
 * Write the customer's order-message into column J ("Comments") for every
 * row touched by a submission. Called right after the quantity writes in
 * submitOrder / changeOrder / addOnToOrder.
 */
export async function writeOrderComment(rows: number[], message: string) {
  const trimmed = message.trim();
  if (!rows.length || !trimmed) return;
  const uniqueRows = Array.from(new Set(rows));
  await writeCells(
    uniqueRows.map((row) => ({ range: `${TAB_CUSTOMERS}!J${row}`, value: trimmed })),
  );
}

/**
 * Write quantities into column F (stock) or G (estimate) of the Freezer /
 * Production tab on the active spreadsheet.
 */
export async function writeSectionColumn(
  section: "Production" | "Freezer",
  column: "F" | "G",
  entries: Array<{ row: number; quantity: number }>,
) {
  if (!entries.length) return;
  const tab = sectionTabName(section);
  await writeCells(
    entries.map((e) => ({
      range: `${tab}!${column}${e.row}`,
      value: e.quantity > 0 ? String(e.quantity) : "",
    })),
  );
}

function normCustomerKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Write a new driver name into column D of "Customer Order Details" for
 * EVERY row belonging to this customer on the active (day-based) sheet.
 * Returns the number of rows updated (0 if the customer wasn't found).
 */
export async function writeCustomerDriver(
  customerName: string,
  driver: string,
): Promise<number> {
  const all = await readCustomerRows();
  const target = normCustomerKey(customerName);
  const rows: number[] = [];
  for (let i = 1; i < all.length; i++) {
    if (normCustomerKey(all[i]?.[0] ?? "") === target) rows.push(i + 1);
  }
  if (!rows.length) return 0;

  await writeCells(
    rows.map((row) => ({ range: `${TAB_CUSTOMERS}!D${row}`, value: driver })),
  );
  return rows.length;
}

/** Append new customer rows. Returns the starting row number of the appended block. */
export async function appendCustomerRows(
  rows: Array<{ customer: string; product: string; driver: string }>,
): Promise<number> {
  if (!rows.length) return 0;
  const sheets = await getSheetsClient();
  const values = rows.map((r) => [r.customer, r.product, "", r.driver, "No"]);

  const res = await sheets.spreadsheets.values.append({
    spreadsheetId: getActiveSheetId(),
    range: `${TAB_CUSTOMERS}!A:E`,
    valueInputOption: "USER_ENTERED",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values },
  });

  // updatedRange looks like "'Customer Order Details'!A742:E750"
  const updatedRange: string = res.data.updates?.updatedRange ?? "";
  const m = updatedRange.match(/!\w+(\d+):/);
  return m ? parseInt(m[1], 10) : 0;
}

// Cache is keyed by sheet ID so switching sheets gets a fresh lookup.
const _customerSheetIdCache = new Map<string, number>();

export async function getCustomerSheetId(): Promise<number> {
  const sheetId = getActiveSheetId();
  if (_customerSheetIdCache.has(sheetId)) {
    return _customerSheetIdCache.get(sheetId)!;
  }

  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: "sheets.properties",
  });
  const sheetList = res.data.sheets ?? [];
  const s = sheetList.find((x) => x.properties?.title === TAB_CUSTOMERS);
  if (!s || s.properties?.sheetId == null) {
    throw new Error(`Tab "${TAB_CUSTOMERS}" not found in sheet ${sheetId}`);
  }

  _customerSheetIdCache.set(sheetId, s.properties.sheetId);
  return s.properties.sheetId;
}

/**
 * Insert a new row for a customer immediately below their last existing row.
 * Copies col A (customer), D (driver) from the row above; sets B (product),
 * C (quantity). Column E (the Yes/No indicator) is copied as a FORMULA —
 * not a static value — from the row above via a Sheets copyPaste request,
 * so the Sheets API shifts its relative references (e.g. C245 → C246) the
 * same way dragging the formula down in the UI would. This keeps the new
 * row's Yes/No live and reactive instead of frozen at whatever the row
 * above happened to show at insert time.
 *
 * Returns the inserted row number (1-based).
 */
export async function insertCustomerProductRow(opts: {
  customerName: string;
  productName: string;
  quantity: number;
  /** Driver to stamp into column D when this customer has no rows at all yet
   *  (brand-new customer). Defaults to "Collection" like the old behaviour. */
  driver?: string;
}): Promise<number> {
  const all = await readCustomerRows();
  const target = normCustomerKey(opts.customerName);
  let lastRow1 = -1; // 1-based
  for (let i = 1; i < all.length; i++) {
    if (normCustomerKey(all[i]?.[0] ?? "") === target) lastRow1 = i + 1;
  }
  if (lastRow1 < 0) {
    // Customer doesn't exist yet — append at bottom
    const r = await appendCustomerRows([
      {
        customer: opts.customerName,
        product: opts.productName,
        driver: (opts.driver ?? "").trim() || "Collection",
      },
    ]);
    if (opts.quantity > 0)
      await writeOrderQuantities([{ row: r, quantity: opts.quantity }]);
    return r;
  }

  const sheetId = await getCustomerSheetId();
  const above = all[lastRow1 - 1] ?? [];
  const driver = (above[3] ?? "Collection").trim() || "Collection";

  const sheets = await getSheetsClient();
  const newRow = lastRow1 + 1;

  // Insert the blank row, then copy column E's FORMULA (not its computed
  // value) from the row above down into the new row, in the same
  // batchUpdate call. inheritFromBefore only copies cell formatting — it
  // does not copy formulas — so the copyPaste request is what actually
  // makes the Yes/No cell live again on the new row.
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: getActiveSheetId(),
    requestBody: {
      requests: [
        {
          insertDimension: {
            range: {
              sheetId,
              dimension: "ROWS",
              startIndex: lastRow1,
              endIndex: lastRow1 + 1,
            },
            inheritFromBefore: true,
          },
        },
        {
          copyPaste: {
            source: {
              sheetId,
              startRowIndex: lastRow1 - 1, // 0-based row above (unaffected by the insert)
              endRowIndex: lastRow1,
              startColumnIndex: COL_E_INDEX,
              endColumnIndex: COL_E_INDEX + 1,
            },
            destination: {
              sheetId,
              startRowIndex: newRow - 1, // 0-based new row
              endRowIndex: newRow,
              startColumnIndex: COL_E_INDEX,
              endColumnIndex: COL_E_INDEX + 1,
            },
            pasteType: "PASTE_FORMULA",
          },
        },
      ],
    },
  });

  await writeCells(
    [
      { range: `${TAB_CUSTOMERS}!A${newRow}`, value: opts.customerName },
      { range: `${TAB_CUSTOMERS}!B${newRow}`, value: opts.productName },
      {
        range: `${TAB_CUSTOMERS}!C${newRow}`,
        value: opts.quantity > 0 ? String(opts.quantity) : "",
      },
      { range: `${TAB_CUSTOMERS}!D${newRow}`, value: driver },
      // Column E intentionally NOT written here — its formula was just
      // copied down above and will recalculate from this row's own C value.
    ],
  );
  return newRow;
}

/**
 * Add-on write: for a given product row, find the next empty column starting
 * at F, write the add-on quantity there, and update column C so it sums the
 * original value plus all filled add-on columns.
 */
export async function addOnQuantityToRow(
  row: number,
  quantity: number,
): Promise<string> {
  if (quantity <= 0) return "";
  const sheets = await getSheetsClient();

  // Read current C (as formula) and F..Z values
  const [cValueRes, fzValuesRes] = await Promise.all([
    sheets.spreadsheets.values.get({
      spreadsheetId: getActiveSheetId(),
      range: `${TAB_CUSTOMERS}!C${row}`,
      valueRenderOption: "FORMULA",
    }),
    sheets.spreadsheets.values.get({
      spreadsheetId: getActiveSheetId(),
      range: `${TAB_CUSTOMERS}!F${row}:Z${row}`,
    }),
  ]);

  const cRaw = (cValueRes.data.values?.[0]?.[0] ?? "").toString();
  const fz = (fzValuesRes.data.values?.[0] ?? []) as string[];

  // Find next empty column index (0 = F, 1 = G, ...)
  let idx = 0;
  while (idx < fz.length && (fz[idx] ?? "").toString().trim() !== "") idx++;
  if (idx > 19) throw new Error("No empty add-on column available (F..Z full)");
  const colLetter = String.fromCharCode("F".charCodeAt(0) + idx);

  // Build new C formula: original + every filled add-on column (F..colLetter)
  const filledLetters: string[] = [];
  for (let i = 0; i < idx; i++)
    filledLetters.push(String.fromCharCode("F".charCodeAt(0) + i));
  filledLetters.push(colLetter);

  let baseExpr: string;
  if (cRaw.startsWith("=")) {
    baseExpr = cRaw.slice(1);
    // Detect existing add-on tokens "+F<row>"..."+Z<row>" and drop them, then re-add fresh.
    const tokenRe = new RegExp(`\\+\\s*[F-Z]${row}\\b`, "g");
    baseExpr = baseExpr.replace(tokenRe, "").trim();
  } else {
    const numeric = cRaw.trim();
    baseExpr = numeric === "" ? "0" : numeric;
  }
  const newFormula =
    `=${baseExpr}+` + filledLetters.map((L) => `${L}${row}`).join("+");

  await writeCells(
    [
      { range: `${TAB_CUSTOMERS}!${colLetter}${row}`, value: String(quantity) },
      { range: `${TAB_CUSTOMERS}!C${row}`, value: newFormula },
    ],
    cRaw.startsWith("=") || parseQtyLoose(cRaw) > 0 ? [row] : [], // only a change if C already had a value
  );
  return colLetter;
}

/**
 * Blank out every add-on column (F..Z) for the given rows. Used by
 * changeOrder to fully reset a customer's prior order — including any
 * add-on quantities written via addOnQuantityToRow — before writing the
 * new quantities in.
 */
export async function clearAddOnColumns(rows: number[]) {
  if (!rows.length) return;
  const entries: Array<{ range: string; value: string }> = [];
  for (const row of rows) {
    for (let i = 0; i < 21; i++) {
      // F..Z inclusive — EXCEPT L, M, N (i = 6..8): those hold the sheet's
      // "changed" stamp, its timestamp and the photo link. They are written by
      // the sheet's own script and must never be blanked by the app.
      if (i >= 6 && i <= 8) continue;
      const col = String.fromCharCode("F".charCodeAt(0) + i);
      entries.push({ range: `${TAB_CUSTOMERS}!${col}${row}`, value: "" });
    }
  }
  await writeCells(entries);
}
