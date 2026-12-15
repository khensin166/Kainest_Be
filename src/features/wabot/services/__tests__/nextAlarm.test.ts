import { describe, it, expect } from "vitest";
import {
  computeNextAlarmPlan,
  isWithinAutoSyncWindow,
  verifyAlarmToken,
} from "../NextAlarmController.js";

describe("NextAlarmController — Alarm Schedule Mapping & Token Verification", () => {
  it("verifies X-Alarm-Token using constant-time comparison", () => {
    expect(verifyAlarmToken("my-secret-token", "my-secret-token")).toBe(true);
    expect(verifyAlarmToken("  my-secret-token  ", "my-secret-token")).toBe(true);
    expect(verifyAlarmToken("wrong-token", "my-secret-token")).toBe(false);
    expect(verifyAlarmToken("short", "my-secret-token")).toBe(false);
    expect(verifyAlarmToken(undefined, "my-secret-token")).toBe(false);
    expect(verifyAlarmToken("anything", "")).toBe(false);
  });

  it("maps WFO ALTO to 06:00 and WFH ALTO to 07:30", () => {
    expect(computeNextAlarmPlan("WFO", 1)).toEqual({
      should_set_alarm: true,
      alarm_hour: 6,
      alarm_minute: 0,
      alarm_time: "06:00",
      alarm_label: "Kainest: Bangun WFO ALTO (09:00)",
    });

    expect(computeNextAlarmPlan("WFH", 2)).toEqual({
      should_set_alarm: true,
      alarm_hour: 7,
      alarm_minute: 30,
      alarm_time: "07:30",
      alarm_label: "Kainest: Bangun WFH ALTO (09:00)",
    });
  });

  it("maps Shift 1 -> 05:00, Shift 2 -> 07:00 (Sunday 08:30), Shift 3 -> 13:00", () => {
    expect(computeNextAlarmPlan("1", 3)).toMatchObject({
      should_set_alarm: true,
      alarm_hour: 5,
      alarm_minute: 0,
      alarm_time: "05:00",
    });

    // Shift 2 hari biasa
    expect(computeNextAlarmPlan("2", 4)).toMatchObject({
      should_set_alarm: true,
      alarm_hour: 7,
      alarm_minute: 0,
      alarm_time: "07:00",
    });

    // Shift 2 hari Minggu -> 08:30 untuk Ibadah Pagi
    expect(computeNextAlarmPlan("2", 0)).toMatchObject({
      should_set_alarm: true,
      alarm_hour: 8,
      alarm_minute: 30,
      alarm_time: "08:30",
    });

    expect(computeNextAlarmPlan("3", 6)).toMatchObject({
      should_set_alarm: true,
      alarm_hour: 13,
      alarm_minute: 0,
      alarm_time: "13:00",
    });
  });

  it("sets 07:00 alarm on Sunday LS and disables alarm on Saturday or weekday national holiday LS", () => {
    // LS Minggu -> tetap pasang alarm jam 07:00 untuk Ibadah Minggu
    expect(computeNextAlarmPlan("LS", 0)).toEqual({
      should_set_alarm: true,
      alarm_hour: 7,
      alarm_minute: 0,
      alarm_time: "07:00",
      alarm_label: "Kainest: Bangun Ibadah Minggu",
    });

    // LS Sabtu -> OFF
    expect(computeNextAlarmPlan("LS", 6)).toEqual({
      should_set_alarm: false,
      alarm_hour: null,
      alarm_minute: null,
      alarm_time: null,
      alarm_label: "Hari Libur (LS)",
    });

    // LS Hari Libur Nasional (Jumat) -> OFF dengan nama hari libur
    expect(computeNextAlarmPlan("LS", 5, "Hari Raya Natal")).toEqual({
      should_set_alarm: false,
      alarm_hour: null,
      alarm_minute: null,
      alarm_time: null,
      alarm_label: "Libur Nasional: Hari Raya Natal",
    });
  });

  it("restricts auto-sync fallback strictly to [-30, +45] days around today (SEC-011)", () => {
    const now = new Date("2026-12-15T12:00:00+07:00");
    expect(isWithinAutoSyncWindow(new Date("2026-12-16T12:00:00+07:00"), now)).toBe(true);
    expect(isWithinAutoSyncWindow(new Date("2026-11-20T12:00:00+07:00"), now)).toBe(true);
    expect(isWithinAutoSyncWindow(new Date("2027-01-20T12:00:00+07:00"), now)).toBe(true);
    // Tanggal terlalu jauh di masa depan / lampau harus ditolak untuk auto-sync
    expect(isWithinAutoSyncWindow(new Date("2030-01-01T12:00:00+07:00"), now)).toBe(false);
    expect(isWithinAutoSyncWindow(new Date("2020-01-01T12:00:00+07:00"), now)).toBe(false);
    expect(isWithinAutoSyncWindow(new Date("invalid"), now)).toBe(false);
  });
});
