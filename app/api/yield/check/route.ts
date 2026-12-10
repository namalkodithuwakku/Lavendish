import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
// The first baseline can read several future months for all ten hotels.
// Vercel Hobby supports up to 300 seconds for a function invocation.
export const maxDuration = 300;

const SUPABASE_URL = "https://otiiioaazkanroyzvlkg.supabase.co";
const SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_zMueiaaAsayg8y1fOBazLg_MauoW5hY";

type Profile = {
  hotel_code: string;
  hotel_name: string;
  total_rooms: number | null;
  google_spreadsheet_id: string | null;
  status: string;
};

type Settings = {
  hotel_code: string;
  alert_thresholds: number[];
  future_check_days: number;
  active: boolean;
  threshold_75_action: string;
  threshold_90_action: string;
  threshold_100_action: string;
  closure_action: string;
};

type Band = {
  sold_from: number;
  sold_to: number;
  rate: number;
};

type Plan = {
  hotel_code: string;
  plan_code: string;
  plan_name: string;
  currency: string;
  effective_from: string;
  effective_to: string | null;
  active: boolean;
  yield_rate_bands: Band[];
};

type SuggestedRate = {
  planCode: string;
  planName: string;
  currency: string;
  rate: number;
  soldFrom: number;
  soldTo: number;
};

type Snapshot = {
  hotel_code: string;
  stay_date: string;
  total_rooms: number;
  rooms_sold: number;
  available_rooms: number;
  occupancy_percent: number;
  threshold_level: number | null;
  suggested_rates: SuggestedRate[];
  source_breakdown?: { name: string; rooms: number }[];
  functions?: number;
  allotment?: number;
};

type SheetDay = {
  day: number;
  occupied?: number;
  roomsSold?: number;
};

type SheetSource = {
  name: string;
  days?: { day: number; rooms: number }[];
};

function sourceBreakdown(
  sheet: {
    dailySources?: { day: number; rooms: { name: string; rooms: number }[] }[];
    sources?: SheetSource[];
  },
  day: number,
) {
  const direct = sheet.dailySources?.find((entry) => entry.day === day)?.rooms;
  if (direct)
    return direct
      .map((entry) => ({ name: String(entry.name).trim(), rooms: Number(entry.rooms || 0) }))
      .filter((entry) => entry.name && entry.rooms > 0);
  return (sheet.sources ?? [])
    .map((source) => ({
      name: String(source.name).trim(),
      rooms: Number(source.days?.find((entry) => entry.day === day)?.rooms ?? 0),
    }))
    .filter((entry) => entry.name && entry.rooms > 0);
}

function adminClient() {
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!key) throw new Error("SUPABASE_SECRET_KEY is not configured");

  return createClient(SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function isoDate(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(
    2,
    "0",
  )}-${String(date.getDate()).padStart(2, "0")}`;
}

function monthKey(date: Date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}`;
}

function thresholdFor(percent: number, thresholds: number[]) {
  return (
    [...thresholds]
      .sort((a, b) => a - b)
      .filter((value) => percent >= value)
      .at(-1) ?? null
  );
}

function actionFor(level: number | null, settings: Settings) {
  if (level === settings.alert_thresholds[2])
    return settings.threshold_100_action;
  if (level === settings.alert_thresholds[1])
    return settings.threshold_90_action;
  if (level === settings.alert_thresholds[0])
    return settings.threshold_75_action;
  return "NOTIFY";
}

function yieldCategorySignature(snapshot: Pick<Snapshot,"threshold_level"|"suggested_rates">) {
  const rates = (snapshot.suggested_rates ?? [])
    .map((rate) => ({
      planCode: String(rate.planCode ?? ""),
      currency: String(rate.currency ?? ""),
      rate: Number(rate.rate ?? 0),
      soldFrom: Number(rate.soldFrom ?? 0),
      soldTo: Number(rate.soldTo ?? 0),
    }))
    .sort((a,b)=>a.planCode.localeCompare(b.planCode));
  return JSON.stringify({ threshold: snapshot.threshold_level ?? null, rates });
}

function sameYieldCategory(previous: Snapshot,current: Snapshot) {
  return yieldCategorySignature(previous) === yieldCategorySignature(current);
}

function suggestedRates(
  plans: Plan[],
  hotelCode: string,
  stayDate: string,
  roomsSold: number,
) {
  return plans
    .filter(
      (plan) =>
        plan.hotel_code === hotelCode &&
        plan.active &&
        plan.effective_from <= stayDate &&
        (!plan.effective_to || plan.effective_to >= stayDate),
    )
    .flatMap((plan) => {
      const band = [...(plan.yield_rate_bands ?? [])]
        .sort((a, b) => a.sold_from - b.sold_from)
        .find(
          (item) =>
            roomsSold >= item.sold_from && roomsSold <= item.sold_to,
        );

      return band
        ? [
            {
              planCode: plan.plan_code,
              planName: plan.plan_name,
              currency: plan.currency,
              rate: Number(band.rate),
              soldFrom: band.sold_from,
              soldTo: band.sold_to,
            },
          ]
        : [];
    })
    .sort((a, b) => a.planCode.localeCompare(b.planCode));
}

async function requireMaster(request: NextRequest) {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";

  if (!token) return false;

  const authClient = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const {
    data: { user },
    error: userError,
  } = await authClient.auth.getUser(token);

  if (userError || !user) return false;

  // The login token proves the caller's identity. Use the secure server client
  // for the role lookup so this API check is not affected by browser RLS state.
  const { data, error } = await adminClient()
    .from("occupancy_user_access")
    .select("role,active")
    .eq("user_id", user.id)
    .maybeSingle();

  return !error && data?.active === true && data.role === "MASTER_ADMIN";
}

async function readMonth(profile: Profile, year: number, month: number) {
  const scriptUrl = process.env.OCCUPANCY_SCRIPT_URL;
  const token = process.env.OCCUPANCY_API_TOKEN;

  if (!scriptUrl || !token)
    throw new Error("Google Sheet reader is not configured");

  const target = new URL(scriptUrl);
  target.searchParams.set("action", "read");
  target.searchParams.set("token", token);
  target.searchParams.set("sheetId", profile.google_spreadsheet_id!);
  target.searchParams.set("year", String(year));
  target.searchParams.set("month", String(month));

  const response = await fetch(target, {
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
    headers: { Accept: "application/json" },
  });

  if (!response.ok) throw new Error(`Reader returned ${response.status}`);

  const data = (await response.json()) as {
    success?: boolean;
    error?: string;
    totalRooms?: number;
    days?: SheetDay[];
    lastUpdatedDate?: string;
    lastUpdatedTime?: string;
    sources?: SheetSource[];
    dailySources?: { day: number; rooms: { name: string; rooms: number }[] }[];
    functions?: number;
    allotment?: number;
  };

  if (!data.success) throw new Error(data.error ?? "Sheet reader failed");
  return data;
}

async function upsertDetectionSnapshot(
  db: SupabaseClient,
  snapshot: Snapshot,
  sourceUpdatedAt: string,
) {
  const { error } = await db
    .from("yield_detection_snapshots")
    .upsert(
      {
        hotel_code: snapshot.hotel_code,
        stay_date: snapshot.stay_date,
        total_rooms: snapshot.total_rooms,
        rooms_sold: snapshot.rooms_sold,
        available_rooms: snapshot.available_rooms,
        occupancy_percent: snapshot.occupancy_percent,
        threshold_level: snapshot.threshold_level,
        suggested_rates: snapshot.suggested_rates,
        source_updated_at: sourceUpdatedAt,
        last_checked_at: new Date().toISOString(),
      },
      { onConflict: "hotel_code,stay_date" },
    );

  if (error) throw error;
}

async function upsertDashboardSnapshot(
  db: SupabaseClient,
  snapshot: Snapshot,
  sourceUpdatedAt: string,
) {
  const { error } = await db
    .from("yield_occupancy_snapshots")
    .upsert(
      {
        ...snapshot,
        source_updated_at: sourceUpdatedAt,
        last_checked_at: new Date().toISOString(),
      },
      { onConflict: "hotel_code,stay_date" },
    );

  if (error) throw error;
}

async function createAlert(
  db: SupabaseClient,
  profile: Profile,
  settings: Settings,
  previous: Snapshot,
  current: Snapshot,
) {
  const increased = current.rooms_sold > previous.rooms_sold;
  const wasFull = previous.available_rooms <= 0;
  const isFull = current.available_rooms <= 0;

  const alertType: "RATE_UPDATE" | "OTA_CLOSURE" | "OTA_REOPEN" =
    isFull && !wasFull
      ? "OTA_CLOSURE"
      : !isFull && wasFull
        ? "OTA_REOPEN"
        : "RATE_UPDATE";

  const action =
    alertType === "OTA_CLOSURE"
      ? settings.closure_action
      : actionFor(current.threshold_level, settings);

  if (action === "OFF") return false;

  const payload = {
    hotelName: profile.hotel_name,
    stayDate: current.stay_date,
    direction: increased
      ? "INCREASED"
      : current.rooms_sold < previous.rooms_sold
        ? "DECREASED"
        : "UNCHANGED",
    previous,
    current,
    suggestedRates: current.suggested_rates,
    missingRateRule: current.suggested_rates.length === 0,
  };

  const record = {
    hotel_code: profile.hotel_code,
    stay_date: current.stay_date,
    alert_type: alertType,
    threshold: current.threshold_level,
    total_rooms: current.total_rooms,
    rooms_sold: current.rooms_sold,
    available_rooms: current.available_rooms,
    occupancy_percent: current.occupancy_percent,
    previous_rooms_sold: previous.rooms_sold,
    rooms_change: current.rooms_sold - previous.rooms_sold,
    previous_available_rooms: previous.available_rooms,
    previous_occupancy_percent: previous.occupancy_percent,
    suggested_rates: current.suggested_rates,
    recommended_rate: current.suggested_rates[0]?.rate ?? null,
    currency: current.suggested_rates[0]?.currency ?? null,
    rate_plan_code:
      current.suggested_rates.map((rate) => rate.planCode).join(",") || null,
    action,
    status: "PENDING",
    payload,
    updated_at: new Date().toISOString(),
  };

  const { data: existing } = await db
    .from("yield_alerts")
    .select("id")
    .eq("hotel_code", profile.hotel_code)
    .eq("stay_date", current.stay_date)
    .eq("alert_type", alertType)
    .in("status", ["PENDING", "STARTED"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) {
    const { error } = await db
      .from("yield_alerts")
      .update(record)
      .eq("id", existing.id);
    if (error) throw error;
    return false;
  }

  const { error } = await db.from("yield_alerts").insert(record);
  if (error) throw error;
  return true;
}

function inventoryTrigger(previous: Snapshot, current: Snapshot) {
  const before = previous.rooms_sold * 100;
  const after = current.rooms_sold * 100;
  const crossed = [25, 50, 75, 90].filter((level) =>
    (before >= level * previous.total_rooms) !==
    (after >= level * current.total_rooms),
  );
  if (crossed.includes(90)) return { threshold: 90, reason: "OCCUPANCY_THRESHOLD" };
  if (previous.available_rooms > 1 && current.available_rooms === 1) {
    return { threshold: null, reason: "ONE_ROOM_LEFT" };
  }
  const threshold = after * previous.total_rooms > before * current.total_rooms
    ? crossed.at(-1)
    : crossed[0];
  return threshold === undefined ? null : { threshold, reason: "OCCUPANCY_THRESHOLD" };
}

async function createInventoryAlert(
  db: SupabaseClient,
  profile: Profile,
  previous: Snapshot,
  current: Snapshot,
  trigger: NonNullable<ReturnType<typeof inventoryTrigger>>,
) {
  const record = {
    hotel_code: profile.hotel_code,
    stay_date: current.stay_date,
    alert_type: "OCCUPANCY",
    threshold: trigger.threshold,
    total_rooms: current.total_rooms,
    rooms_sold: current.rooms_sold,
    available_rooms: current.available_rooms,
    occupancy_percent: current.occupancy_percent,
    previous_rooms_sold: previous.rooms_sold,
    rooms_change: current.rooms_sold - previous.rooms_sold,
    previous_available_rooms: previous.available_rooms,
    previous_occupancy_percent: previous.occupancy_percent,
    suggested_rates: current.suggested_rates,
    recommended_rate: null,
    currency: null,
    rate_plan_code: null,
    action: "RECOMMEND",
    status: "PENDING",
    payload: {
      hotelName: profile.hotel_name,
      stayDate: current.stay_date,
      recommendation: "Review and adjust channel-manager inventory",
      trigger: trigger.reason,
      previous,
      current,
    },
    updated_at: new Date().toISOString(),
  };
  const { data: existing } = await db.from("yield_alerts").select("id").eq("hotel_code",profile.hotel_code).eq("stay_date",current.stay_date).eq("alert_type","OCCUPANCY").in("status",["PENDING","STARTED"]).order("created_at",{ascending:false}).limit(1).maybeSingle();
  if(existing){const {error}=await db.from("yield_alerts").update(record).eq("id",existing.id);if(error)throw error;return false}
  const {error}=await db.from("yield_alerts").insert(record);if(error)throw error;return true;
}

async function runEngine(hotelCode?: string) {
  const db = adminClient();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const [
    { data: profiles, error: profileError },
    { data: settingsRows, error: settingsError },
    { data: plans, error: planError },
  ] = await Promise.all([
    db
      .from("occupancy_profiles")
      .select(
        "hotel_code,hotel_name,total_rooms,google_spreadsheet_id,status",
      )
      .eq("status", "Active"),
    db.from("yield_settings").select("*").eq("active", true),
    db
      .from("yield_rate_plans")
      .select(
        "hotel_code,plan_code,plan_name,currency,effective_from,effective_to,active,yield_rate_bands(sold_from,sold_to,rate)",
      )
      .eq("active", true),
  ]);

  if (profileError || settingsError || planError)
    throw profileError ?? settingsError ?? planError;

  const settingsByHotel = new Map(
    (settingsRows ?? []).map((row) => [row.hotel_code, row as Settings]),
  );

  const activeProfiles = (profiles ?? []).filter(
    (profile) =>
      profile.google_spreadsheet_id &&
      settingsByHotel.has(profile.hotel_code) &&
      (!hotelCode || profile.hotel_code === hotelCode),
  ) as Profile[];

  const jobs: {
    profile: Profile;
    settings: Settings;
    cursor: Date;
    end: Date;
  }[] = [];

  for (const profile of activeProfiles) {
    const settings = settingsByHotel.get(profile.hotel_code)!;
    const end = new Date(today);
    end.setDate(end.getDate() + settings.future_check_days - 1);

    for (
      let cursor = new Date(today.getFullYear(), today.getMonth(), 1);
      cursor <= end;
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)
    ) {
      jobs.push({ profile, settings, cursor, end });
    }
  }

  let checkedDates = 0;
  let createdAlerts = 0;
  let updatedSnapshots = 0;
  let baselines = 0;
  let jobIndex = 0;
  const failures: string[] = [];

  async function processJob(job: (typeof jobs)[number]) {
    const { profile, settings, cursor, end } = job;

    try {
      const sheet = await readMonth(
        profile,
        cursor.getFullYear(),
        cursor.getMonth() + 1,
      );

      const totalRooms = Number(sheet.totalRooms || profile.total_rooms || 0);
      if (!Number.isSafeInteger(totalRooms) || totalRooms <= 0) throw new Error("Total Rooms is missing");

      const monthDates = (sheet.days ?? [])
        .map((day) => ({
          date: new Date(
            cursor.getFullYear(),
            cursor.getMonth(),
            Number(day.day),
          ),
          sold: Number(day.occupied ?? day.roomsSold ?? NaN),
        }))
        .filter((item) => item.date >= today && item.date <= end);

      const dates = monthDates.map((item) => isoDate(item.date));
      const { data: previousRows, error } = dates.length
        ? await db
            .from("yield_detection_snapshots")
            .select("*")
            .eq("hotel_code", profile.hotel_code)
            .in("stay_date", dates)
        : { data: [], error: null };

      if (error) throw error;

      const previousByDate = new Map(
        (previousRows ?? []).map((row) => [
          row.stay_date,
          row as Snapshot,
        ]),
      );

      for (const item of monthDates) {
        if (!Number.isSafeInteger(item.sold) || item.sold < 0) {
          failures.push(`${profile.hotel_code} ${isoDate(item.date)}: invalid rooms sold`);
          continue;
        }
        const stayDate = isoDate(item.date);
        const rates = suggestedRates(
          (plans ?? []) as Plan[],
          profile.hotel_code,
          stayDate,
          item.sold,
        );
        const percent = Number(((item.sold / totalRooms) * 100).toFixed(2));

        const current: Snapshot = {
          hotel_code: profile.hotel_code,
          stay_date: stayDate,
          total_rooms: totalRooms,
          rooms_sold: item.sold,
          available_rooms: totalRooms - item.sold,
          occupancy_percent: percent,
          threshold_level: thresholdFor(percent, settings.alert_thresholds),
          suggested_rates: rates,
          source_breakdown: sourceBreakdown(sheet, item.date.getDate()),
          functions: Number(sheet.functions || 0),
          allotment: Number(sheet.allotment || 0),
        };

        const previous = previousByDate.get(stayDate);
        checkedDates++;

        if (!previous) {
          baselines++;
        } else {
          const changed = previous.rooms_sold !== current.rooms_sold;
          const categoryChanged = !sameYieldCategory(previous,current);
          const fullStateChanged =
            (previous.available_rooms <= 0) !== (current.available_rooms <= 0);

          if (fullStateChanged) {
            if (await createAlert(db, profile, settings, previous, current)) createdAlerts++;
          } else {
            if (changed && categoryChanged && await createAlert(db, profile, settings, previous, current)) {
              createdAlerts++;
            }
            const trigger = current.available_rooms > 0 ? inventoryTrigger(previous, current) : null;
            if (trigger && await createInventoryAlert(db, profile, previous, current, trigger)) {
              createdAlerts++;
            }
          }
        }

        const sourceUpdatedAt = `${sheet.lastUpdatedDate ?? ""} ${
          sheet.lastUpdatedTime ?? ""
        }`.trim();

        await Promise.all([
          upsertDetectionSnapshot(db, current, sourceUpdatedAt),
          upsertDashboardSnapshot(db, current, sourceUpdatedAt),
        ]);
        updatedSnapshots++;
      }
    } catch (error) {
      failures.push(
        `${profile.hotel_code} ${monthKey(cursor)}: ${
          error instanceof Error ? error.message : "Check failed"
        }`,
      );
    }
  }

  async function worker() {
    while (jobIndex < jobs.length) {
      const job = jobs[jobIndex++];
      await processJob(job);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(6, jobs.length) }, () => worker()),
  );

  return {
    success: true,
    hotels: activeProfiles.length,
    checkedDates,
    updatedSnapshots,
    baselines,
    createdAlerts,
    failures,
    checkedAt: new Date().toISOString(),
  };
}

async function authorized(request: NextRequest) {
  if (request.method === "POST") return requireMaster(request);

  const authorization = request.headers.get("authorization") ?? "";

  // Accept either supported environment-variable name independently.
  // This prevents an old YIELD_CRON_SECRET from overriding a valid CRON_SECRET.
  const acceptedSecrets = [
    process.env.CRON_SECRET,
    process.env.YIELD_CRON_SECRET,
  ].filter((secret): secret is string => Boolean(secret));

  return acceptedSecrets.some(
    (secret) => authorization === `Bearer ${secret}`,
  );
}

export async function POST(request: NextRequest) {
  if (!(await authorized(request)))
    return NextResponse.json(
      { success: false, error: "Master Admin access required" },
      { status: 403 },
    );

  try {
    const hotelCode =
      request.nextUrl.searchParams.get("hotel")?.trim().toUpperCase() ||
      undefined;
    return NextResponse.json(await runEngine(hotelCode));
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Yield check failed",
      },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  if (!(await authorized(request)))
    return NextResponse.json(
      { success: false, error: "Cron authorization required" },
      { status: 401 },
    );

  try {
    return NextResponse.json(await runEngine());
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Yield check failed",
      },
      { status: 500 },
    );
  }
}
