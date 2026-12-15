import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildSplitBlastMessage,
  checkAndConsumeSplitBlastQuota,
  resetSplitBlastQuotaForTest,
} from "../features/split/services/splitController.js";
import {
  extractCloudinaryPublicId,
  isAllowedAvatarUrl,
} from "../features/profile/services/profileController.js";
import { updateNoteUseCase } from "../features/notes/domain/use-cases/UpdateNoteUseCase.js";
import { noteRepository } from "../features/notes/data/NoteRepository.js";
import { updateTransactionUseCase } from "../features/budgeting/domain/use-cases/UpdateTransactionUseCase.js";
import { transactionRepository } from "../features/budgeting/data/TransactionRepository.js";
import { gowaWebhookController } from "../features/wabot/services/GowaWebhookController.js";

describe("Security Remediations (SEC-005 through SEC-009)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("SEC-005: Split Bill Blast Quota & Server-Side Message Generation", () => {
    beforeEach(() => {
      resetSplitBlastQuotaForTest();
    });

    it("builds deterministic split bill message from saved session summaryText", () => {
      const msg = buildSplitBlastMessage({
        id: "sess-123",
        summaryText: "Tagihan Makan Siang: Budi Rp 50.000",
      });
      expect(msg).toContain("Tagihan Makan Siang: Budi Rp 50.000");
      expect(msg).toContain("/share/split/sess-123");
    });

    it("enforces daily blast quota of 10 per user", () => {
      const now = Date.now();
      for (let i = 0; i < 10; i++) {
        expect(checkAndConsumeSplitBlastQuota("user-a", now).allowed).toBe(true);
      }
      expect(checkAndConsumeSplitBlastQuota("user-a", now)).toEqual({
        allowed: false,
        remaining: 0,
      });
      // User lain masih memiliki kuota independen
      expect(checkAndConsumeSplitBlastQuota("user-b", now).allowed).toBe(true);
    });
  });

  describe("SEC-006: Cloudinary Avatar URL Validation & User-Scoped Public ID Extraction", () => {
    it("extracts nested user-scoped Cloudinary public_id accurately", () => {
      const url =
        "https://res.cloudinary.com/demo-cloud/image/upload/v1730000000/kainest_avatars/user-123/avatar_abc.webp";
      expect(extractCloudinaryPublicId(url)).toBe("kainest_avatars/user-123/avatar_abc");
    });

    it("rejects non-HTTPS, non-Cloudinary, wrong cloudName, or path traversal URLs", () => {
      expect(
        isAllowedAvatarUrl(
          "https://res.cloudinary.com/demo-cloud/image/upload/v1/kainest_avatars/u1/img.jpg",
          "demo-cloud"
        )
      ).toBe(true);
      expect(
        isAllowedAvatarUrl(
          "https://res.cloudinary.com/other-cloud/image/upload/v1/kainest_avatars/u1/img.jpg",
          "demo-cloud"
        )
      ).toBe(false);
      expect(
        isAllowedAvatarUrl(
          "http://res.cloudinary.com/demo-cloud/image/upload/v1/kainest_avatars/u1/img.jpg",
          "demo-cloud"
        )
      ).toBe(false);
      expect(
        isAllowedAvatarUrl(
          "https://evil.example.com/kainest_avatars/u1/img.jpg",
          "demo-cloud"
        )
      ).toBe(false);
      expect(
        isAllowedAvatarUrl(
          "https://res.cloudinary.com/demo-cloud/image/upload/v1/kainest_avatars/../other/img.jpg",
          "demo-cloud"
        )
      ).toBe(false);
    });
  });

  describe("SEC-007: UpdateNoteUseCase Null-Couple Guard & is_public Privilege Escalation Fix", () => {
    it("rejects non-author when both note.coupleId and user coupleId are null", async () => {
      vi.spyOn(noteRepository, "findNoteById").mockResolvedValue({
        id: "note-1",
        authorId: "victim-user",
        coupleId: null,
        partnerPermission: "EDITOR",
      } as any);
      const updateSpy = vi.spyOn(noteRepository, "updateNote");

      const result = await updateNoteUseCase("note-1", "attacker-user", null, {
        title: "Hacked",
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe(403);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it("strips is_public when a partner editor (non-author) updates a shared note", async () => {
      vi.spyOn(noteRepository, "findNoteById").mockResolvedValue({
        id: "note-2",
        authorId: "author-user",
        coupleId: "couple-99",
        partnerPermission: "EDITOR",
      } as any);
      const updateSpy = vi
        .spyOn(noteRepository, "updateNote")
        .mockResolvedValue({ id: "note-2", title: "Updated" } as any);

      const result = await updateNoteUseCase("note-2", "partner-user", "couple-99", {
        title: "Updated",
        is_public: true,
      });

      expect(result.success).toBe(true);
      expect(updateSpy).toHaveBeenCalledWith("note-2", { title: "Updated" });
    });

    it("allows the original author to update is_public", async () => {
      vi.spyOn(noteRepository, "findNoteById").mockResolvedValue({
        id: "note-3",
        authorId: "author-user",
        coupleId: "couple-99",
        partnerPermission: "EDITOR",
      } as any);
      const updateSpy = vi
        .spyOn(noteRepository, "updateNote")
        .mockResolvedValue({ id: "note-3", is_public: true } as any);

      const result = await updateNoteUseCase("note-3", "author-user", "couple-99", {
        is_public: true,
      });

      expect(result.success).toBe(true);
      expect(updateSpy).toHaveBeenCalledWith("note-3", { is_public: true });
    });
  });

  describe("SEC-008: GowaWebhookController Fail-Closed in Production", () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origSecret = process.env.GOWA_WEBHOOK_SECRET;

    afterEach(() => {
      process.env.NODE_ENV = origNodeEnv;
      if (origSecret === undefined) {
        delete process.env.GOWA_WEBHOOK_SECRET;
      } else {
        process.env.GOWA_WEBHOOK_SECRET = origSecret;
      }
    });

    it("returns 503 when GOWA_WEBHOOK_SECRET is missing in production", async () => {
      process.env.NODE_ENV = "production";
      delete process.env.GOWA_WEBHOOK_SECRET;

      const jsonMock = vi.fn((body, status) => ({ body, status }));
      const fakeCtx = {
        get: vi.fn(() => undefined),
        req: {
          text: vi.fn(async () => JSON.stringify({ event: "message" })),
          header: vi.fn(() => undefined),
        },
        json: jsonMock,
      } as any;

      await gowaWebhookController(fakeCtx);
      expect(jsonMock).toHaveBeenCalledWith(
        { success: false, message: "Webhook secret is not configured" },
        503
      );
    });
  });

  describe("SEC-009: UpdateTransactionUseCase Amount Validation", () => {
    it("rejects negative, zero, NaN, and Infinity amounts with 400", async () => {
      vi.spyOn(transactionRepository, "findTransactionById").mockResolvedValue({
        id: "tx-1",
        userId: "user-1",
        amount: 25000,
        categoryId: "cat-1",
        date: new Date("2026-12-01T00:00:00Z"),
        type: "EXPENSE",
      } as any);
      const updateSpy = vi.spyOn(transactionRepository, "updateTransaction");

      for (const badAmount of [-50000, 0, Number.NaN, Number.POSITIVE_INFINITY, 1e15]) {
        const res = await updateTransactionUseCase("tx-1", "user-1", {
          amount: badAmount,
        });
        expect(res.success).toBe(false);
        expect(res.status).toBe(400);
      }
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });
});
