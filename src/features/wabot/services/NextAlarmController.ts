import { timingSafeEqual } from "crypto";
import type { Context } from "hono";
import { prisma } from "../../../infrastructure/database/prisma.js";
import { logger } from "../../../infrastructure/logger/logger.js";
import {
  getCachedHolidayName,
  isShiftReminderOwner,
  syncSheetToDatabase,
} from "./ShiftSchedulerService.js";

const DAY_NAMES_ID = [
  "Minggu",
  "Senin",
  "Selasa",
  "Rabu",
  "Kamis",
  "Jumat",
  "Sabtu",
] as const;

export interface AlarmPlan {
  should_set_alarm: boolean;
  alarm_hour: number | null;
  alarm_minute: number | null;
  alarm_time: string | null;
  alarm_label: string;
}

/**
 * Verifikasi konstan-waktu untuk header X-Alarm-Token terhadap ALARM_API_SECRET.
 */
export function verifyAlarmToken(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided.trim(), "utf8");
  const b = Buffer.from(expected.trim(), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Memetakan shift_type & hari dalam seminggu (0=Min .. 6=Sab) ke 1 alarm utama:
 * - Shift 1      -> 05:00
 * - Shift 2      -> 07:00 (khusus Minggu: 08:30 untuk Ibadah Pagi & Shift 2)
 * - Shift 3      -> 13:00
 * - WFO ALTO     -> 06:00
 * - WFH ALTO     -> 07:30
 * - LS Minggu    -> 07:00 (Ibadah Minggu)
 * - LS Lainnya   -> OFF (should_set_alarm: false)
 */
export function computeNextAlarmPlan(
  rawShiftType: string | null | undefined,
  dayOfWeek: number,
  holidayName?: string | null
): AlarmPlan {
  const normalized = (rawShiftType || "LS").trim().toUpperCase();

  if (normalized === "1") {
    return {
      should_set_alarm: true,
      alarm_hour: 5,
      alarm_minute: 0,
      alarm_time: "05:00",
      alarm_label: "Kainest: Bangun Shift 1 (06:00)",
    };
  }

  if (normalized === "2") {
    if (dayOfWeek === 0) {
      return {
        should_set_alarm: true,
        alarm_hour: 8,
        alarm_minute: 30,
        alarm_time: "08:30",
        alarm_label: "Kainest: Ibadah Pagi & Shift 2",
      };
    }
    return {
      should_set_alarm: true,
      alarm_hour: 7,
      alarm_minute: 0,
      alarm_time: "07:00",
      alarm_label: "Kainest: Bangun Shift 2 (14:00)",
    };
  }

  if (normalized === "3") {
    return {
      should_set_alarm: true,
      alarm_hour: 13,
      alarm_minute: 0,
      alarm_time: "13:00",
      alarm_label: "Kainest: Bangun Siang Shift 3 (22:00)",
    };
  }

  if (normalized === "WFO") {
    return {
      should_set_alarm: true,
      alarm_hour: 6,
      alarm_minute: 0,
      alarm_time: "06:00",
      alarm_label: "Kainest: Bangun WFO ALTO (09:00)",
    };
  }

  if (normalized === "WFH") {
    return {
      should_set_alarm: true,
      alarm_hour: 7,
      alarm_minute: 30,
      alarm_time: "07:30",
      alarm_label: "Kainest: Bangun WFH ALTO (09:00)",
    };
  }

  // LS / Libur
  if (dayOfWeek === 0) {
    return {
      should_set_alarm: true,
      alarm_hour: 7,
      alarm_minute: 0,
      alarm_time: "07:00",
      alarm_label: "Kainest: Bangun Ibadah Minggu",
    };
  }

  return {
    should_set_alarm: false,
    alarm_hour: null,
    alarm_minute: null,
    alarm_time: null,
    alarm_label: holidayName ? `Libur Nasional: ${holidayName}` : "Hari Libur (LS)",
  };
}

const AUTO_SYNC_PAST_DAYS = 30;
const AUTO_SYNC_FUTURE_DAYS = 45;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Membatasi fallback auto-sync Google Sheets hanya pada jendela [-30, +45] hari
 * dari hari ini agar parameter ?date= yang jauh tidak memicu abuse quota Google Sheets API.
 */
export function isWithinAutoSyncWindow(targetDate: Date, now: Date = new Date()): boolean {
  if (isNaN(targetDate.getTime())) return false;
  const diffDays = (targetDate.getTime() - now.getTime()) / MS_PER_DAY;
  return diffDays >= -AUTO_SYNC_PAST_DAYS && diffDays <= AUTO_SYNC_FUTURE_DAYS;
}

function resolveTargetWibDate(dayParam?: string, explicitDate?: string): {
  dateStr: string;
  dateObj: Date;
  dayOfWeek: number;
  dayName: string;
} | null {
  const timeZone = "Asia/Jakarta";
  let dateStr: string;

  if (explicitDate && /^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
    dateStr = explicitDate;
  } else {
    const todayWib = new Date().toLocaleDateString("en-CA", { timeZone });
    const base = new Date(`${todayWib}T12:00:00+07:00`);
    if (dayParam !== "today") {
      // Default: tomorrow (dipanggil malam pukul 21:00 untuk alarm besok pagi)
      base.setDate(base.getDate() + 1);
    }
    dateStr = base.toLocaleDateString("en-CA", { timeZone });
  }

  const dateObj = new Date(`${dateStr}T12:00:00+07:00`);
  if (isNaN(dateObj.getTime()) || dateObj.toLocaleDateString("en-CA", { timeZone }) !== dateStr) {
    return null;
  }
  const dayOfWeek = dateObj.getUTCDay();

  return {
    dateStr,
    dateObj,
    dayOfWeek,
    dayName: DAY_NAMES_ID[dayOfWeek],
  };
}

/**
 * GET /wabot/next-alarm?day=tomorrow|today&date=YYYY-MM-DD
 * Header wajib: X-Alarm-Token: <ALARM_API_SECRET>
 *
 * Mengembalikan JSON flat yang ramah Apple Shortcuts (iPhone 11) & MacroDroid (Poco X3).
 */
export const getNextAlarmController = async (c: Context) => {
  const expectedSecret = process.env.ALARM_API_SECRET?.trim() || "";
  if (!expectedSecret) {
    logger.error("[NextAlarm] ALARM_API_SECRET is not configured");
    return c.json(
      { success: false, message: "Alarm sync endpoint is not configured" },
      503
    );
  }

  const providedToken = c.req.header("X-Alarm-Token");
  if (!verifyAlarmToken(providedToken, expectedSecret)) {
    return c.json({ success: false, message: "Unauthorized" }, 401);
  }

  try {
    const dayParam = c.req.query("day");
    const explicitDate = c.req.query("date");
    const resolvedDate = resolveTargetWibDate(dayParam, explicitDate);
    if (!resolvedDate) {
      return c.json({ success: false, message: "Invalid date parameter" }, 400);
    }
    const { dateStr, dateObj, dayOfWeek, dayName } = resolvedDate;

    // Cari semua kandidat user pemilik (default "Kenan", diurutkan nama terpanjang dulu
    // agar selaras dengan matching di ShiftSchedulerService meskipun ada >1 akun bernama "Kenan")
    const users = await prisma.user.findMany({
      select: { id: true, name: true },
    });
    const ownerCandidates = users
      .filter((u) => isShiftReminderOwner(u))
      .sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));

    if (ownerCandidates.length === 0) {
      return c.json(
        { success: false, message: "Owner user not found in database" },
        404
      );
    }

    const ownerIds = ownerCandidates.map((u) => u.id);
    const targetDateUtc = new Date(dateStr);

    let userShift = await prisma.userShift.findFirst({
      where: {
        userId: { in: ownerIds },
        date: targetDateUtc,
      },
    });

    // Auto-sync fallback jika jadwal besok belum ada di DB (dibatasi ke jendela [-30, +45] hari)
    if (
      !userShift &&
      isWithinAutoSyncWindow(dateObj) &&
      process.env.SPREADSHEET_ID &&
      process.env.GOOGLE_API_KEY_SPREADSHEET
    ) {
      logger.info(`[NextAlarm] Jadwal ${dateStr} belum ada di DB, mencoba auto-sync sheet...`);
      try {
        await syncSheetToDatabase(dateObj);
        userShift = await prisma.userShift.findFirst({
          where: {
            userId: { in: ownerIds },
            date: targetDateUtc,
          },
        });
      } catch (syncErr: any) {
        logger.warn("[NextAlarm] Auto-sync sheet gagal, lanjut fallback LS", {
          error: syncErr?.message,
        });
      }
    }

    const shiftType = (userShift?.shift_type || "LS").trim().toUpperCase();
    const holidayName = getCachedHolidayName(dateStr);
    const plan = computeNextAlarmPlan(shiftType, dayOfWeek, holidayName);
    const alarmTimeIso = plan.alarm_time ? `${dateStr}T${plan.alarm_time}:00+07:00` : null;

    return c.json(
      {
        success: true,
        date: dateStr,
        day_name: dayName,
        shift_type: shiftType,
        should_set_alarm: plan.should_set_alarm,
        alarm_hour: plan.alarm_hour,
        alarm_minute: plan.alarm_minute,
        alarm_time: plan.alarm_time,
        alarm_time_iso: alarmTimeIso,
        alarm_label: plan.alarm_label,
        holiday_name: holidayName,
      },
      200
    );
  } catch (err: any) {
    logger.error("[NextAlarm] Error resolving next alarm", { error: err?.message });
    return c.json(
      { success: false, message: "Failed to resolve next alarm" },
      500
    );
  }
};
