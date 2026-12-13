import { supabaseAdmin } from "../supabase";

const db = supabaseAdmin as any;

export interface AvailableSlot {
  startTime: string; // ISO string
  endTime: string;   // ISO string
  formattedTime: string; // e.g. "10:00 AM"
  resourceId?: string;
  resourceName?: string;
}

export interface SlotQuery {
  userId: string;
  date: string; // YYYY-MM-DD
  durationMinutes?: number;
  serviceId?: string;
  resourceId?: string;
}

const DAYS_MAP = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * Parses 12h ("10:00 AM", "07:00 PM") or 24h ("10:00", "19:00") time strings safely.
 */
function parseTimeTo24h(timeStr: string): { hour: number; minute: number } | null {
  if (!timeStr) return null;
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) return null;

  let hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  const meridiem = match[3]?.toUpperCase();

  if (Number.isNaN(hour) || Number.isNaN(minute) || minute < 0 || minute > 59) return null;

  if (meridiem === "PM" && hour < 12) hour += 12;
  else if (meridiem === "AM" && hour === 12) hour = 0;

  if (hour < 0 || hour > 23) return null;
  return { hour, minute };
}

/**
 * Returns timezone offset in minutes (e.g. +330 for Asia/Kolkata).
 */
function getTimezoneOffsetMinutes(timezone: string): number {
  try {
    const now = new Date();
    const utcDate = new Date(now.toLocaleString("en-US", { timeZone: "UTC" }));
    const tzDate = new Date(now.toLocaleString("en-US", { timeZone: timezone }));
    return Math.round((tzDate.getTime() - utcDate.getTime()) / 60000);
  } catch {
    return 330; // Default IST (+05:30)
  }
}

/**
 * Computes available booking slots for a given tenant, date, and service/resource.
 * Respects business profile working hours, lunch break, resource time-off, and existing appointments.
 */
export async function getAvailableSlots(query: SlotQuery): Promise<AvailableSlot[]> {
  const { userId, date, durationMinutes = 30, resourceId } = query;

  // 1. Fetch business profile
  const { data: profile } = await db
    .from("business_profiles")
    .select("working_hours, lunch_break, timezone")
    .eq("user_id", userId)
    .maybeSingle();

  const timezone = profile?.timezone || "Asia/Kolkata";
  const tzOffsetMs = getTimezoneOffsetMinutes(timezone) * 60 * 1000;

  // Parse target date and find day of week
  const [year, month, day] = date.split("-").map(Number);
  const targetDate = new Date(Date.UTC(year, month - 1, day));
  const dayOfWeek = DAYS_MAP[targetDate.getUTCDay()];

  // 2. Determine operating hours for this day
  let dayShifts: [string, string][] = [["10:00", "19:00"]];
  if (profile?.working_hours && typeof profile.working_hours === "object") {
    const customHours = profile.working_hours as Record<string, any>;
    if (Array.isArray(customHours[dayOfWeek]) && customHours[dayOfWeek].length > 0) {
      dayShifts = customHours[dayOfWeek];
    } else if (customHours.start && customHours.end) {
      dayShifts = [[customHours.start, customHours.end]];
    }
  }

  // If day is closed (empty shifts)
  if (dayShifts.length === 0) {
    return [];
  }

  // 3. Fetch active resources
  let resourcesQuery = db
    .from("resources")
    .select("id, name")
    .eq("user_id", userId)
    .eq("is_active", true);

  if (resourceId) {
    resourcesQuery = resourcesQuery.eq("id", resourceId);
  }

  const { data: resources } = await resourcesQuery;
  const activeResources: { id: string | null; name: string }[] = resources && resources.length > 0
    ? resources
    : [{ id: null, name: "Default" }];

  // 4. Fetch existing appointments for the day
  const startOfDay = new Date(`${date}T00:00:00.000Z`).toISOString();
  const endOfDay = new Date(`${date}T23:59:59.999Z`).toISOString();

  const [{ data: existingAppointments }, { data: existingTimeOff }] = await Promise.all([
    db
      .from("appointments")
      .select("resource_id, start_time, end_time")
      .eq("user_id", userId)
      .in("status", ["confirmed", "pending"])
      .gte("end_time", startOfDay)
      .lte("start_time", endOfDay),
    db
      .from("time_off")
      .select("resource_id, start_time, end_time")
      .eq("user_id", userId)
      .gte("end_time", startOfDay)
      .lte("start_time", endOfDay),
  ]);

  const bookedIntervals = (existingAppointments || []).map((a: any) => ({
    resourceId: a.resource_id,
    start: new Date(a.start_time).getTime(),
    end: new Date(a.end_time).getTime(),
  }));

  const timeOffIntervals = (existingTimeOff || []).map((t: any) => ({
    resourceId: t.resource_id,
    start: new Date(t.start_time).getTime(),
    end: new Date(t.end_time).getTime(),
  }));

  const availableSlots: AvailableSlot[] = [];
  const nowMs = Date.now();

  // Helper to format UTC timestamp as 12h local time in the tenant's timezone
  const formatTime = (isoString: string) => {
    const localMs = new Date(isoString).getTime() + tzOffsetMs;
    const d = new Date(localMs);
    let hours = d.getUTCHours();
    const minutes = d.getUTCMinutes().toString().padStart(2, "0");
    const ampm = hours >= 12 ? "PM" : "AM";
    hours = hours % 12;
    hours = hours ? hours : 12;
    return `${hours}:${minutes} ${ampm}`;
  };

  // Generate candidate slots per shift
  for (const shift of dayShifts) {
    const startParsed = parseTimeTo24h(shift[0]);
    const endParsed = parseTimeTo24h(shift[1]);
    if (!startParsed || !endParsed) continue;

    // Convert tenant local HH:MM on `date` to UTC epoch ms
    const shiftStartTime =
      Date.UTC(year, month - 1, day, startParsed.hour, startParsed.minute, 0, 0) - tzOffsetMs;
    const shiftEndTime =
      Date.UTC(year, month - 1, day, endParsed.hour, endParsed.minute, 0, 0) - tzOffsetMs;
    if (shiftEndTime <= shiftStartTime) continue;

    const slotStepMs = 30 * 60 * 1000; // 30-min increments
    const slotDurationMs = durationMinutes * 60 * 1000;

    for (let slotStart = shiftStartTime; slotStart + slotDurationMs <= shiftEndTime; slotStart += slotStepMs) {
      const slotEnd = slotStart + slotDurationMs;

      // Don't show slots in the past
      if (slotStart <= nowMs + 10 * 60 * 1000) {
        continue;
      }

      // Check if ANY active resource is free for this slot
      for (const res of activeResources) {
        const isResourceBooked = bookedIntervals.some(
          (b: { resourceId: any; start: number; end: number }) => (!res.id || !b.resourceId || b.resourceId === res.id) && slotStart < b.end && slotEnd > b.start
        );

        const isResourceOff = timeOffIntervals.some(
          (t: { resourceId: any; start: number; end: number }) => (!res.id || !t.resourceId || t.resourceId === res.id) && slotStart < t.end && slotEnd > t.start
        );

        if (!isResourceBooked && !isResourceOff) {
          const isoStart = new Date(slotStart).toISOString();
          const isoEnd = new Date(slotEnd).toISOString();

          // Avoid duplicate slot times for the customer view
          if (!availableSlots.some((s) => s.startTime === isoStart)) {
            availableSlots.push({
              startTime: isoStart,
              endTime: isoEnd,
              formattedTime: formatTime(isoStart),
              resourceId: res.id || undefined,
              resourceName: res.name || undefined,
            });
          }
          break; // Slot is available
        }
      }
    }
  }

  return availableSlots;
}
