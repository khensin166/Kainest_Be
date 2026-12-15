import { Context } from "hono";
import { SplitBillSessionRepository } from "../domain/SplitBillSessionRepository.js";
import { auth } from "../../../infrastructure/auth.js";
import { sendTextViaGowa } from "../../../utils/gowaService.js";
import { isValidWhatsAppRecipient } from "../../../utils/securityHelpers.js";

const RECEIPT_AI_URL = process.env.RECEIPT_AI_URL || "https://receipt-ai.kenantomfie.com";
const RECEIPT_AI_TOKEN = process.env.RECEIPT_AI_TOKEN || "";
const FRONTEND_BASE_URL = (process.env.FRONTEND_URL || "https://kainest.kenantomfie.com").replace(/\/+$/, "");
const SPLIT_BLAST_DAILY_LIMIT = 10;
const SPLIT_BLAST_WINDOW_MS = 24 * 60 * 60 * 1000;
const splitBlastUsageMap = new Map<string, { count: number; resetAt: number }>();

/**
 * Membangun pesan blast Split Bill secara deterministik dari data sesi tersimpan di DB
 * (mencegah penyalahgunaan endpoint sebagai open WhatsApp spam/phishing relay).
 */
export function buildSplitBlastMessage(session: {
  id: string;
  summaryText: string;
}): string {
  const shareUrl = `${FRONTEND_BASE_URL}/share/split/${session.id}`;
  const promoFooter = [
    "",
    "----------------------------------",
    "⚡ *Mau Split Bill Otomatis & Kelola Keuangan Praktis?*",
    "Gunakan aplikasi *Kainest* untuk scan struk pake AI, bagi tagihan adil, dan atur dompet keuanganmu! 🚀",
    "",
    `🌐 *Website Kainest:* ${FRONTEND_BASE_URL}`,
    `🔗 *Akses Tagihan Ini Online:* ${shareUrl}`,
  ].join("\n");

  const baseText = (session.summaryText || "").trim();
  return baseText ? `${baseText}${promoFooter}` : promoFooter.trim();
}

export function checkAndConsumeSplitBlastQuota(
  userId: string,
  nowMs: number = Date.now()
): { allowed: boolean; remaining: number } {
  const existing = splitBlastUsageMap.get(userId);
  if (!existing || nowMs >= existing.resetAt) {
    splitBlastUsageMap.set(userId, { count: 1, resetAt: nowMs + SPLIT_BLAST_WINDOW_MS });
    return { allowed: true, remaining: SPLIT_BLAST_DAILY_LIMIT - 1 };
  }
  if (existing.count >= SPLIT_BLAST_DAILY_LIMIT) {
    return { allowed: false, remaining: 0 };
  }
  existing.count += 1;
  return { allowed: true, remaining: SPLIT_BLAST_DAILY_LIMIT - existing.count };
}

export function resetSplitBlastQuotaForTest() {
  splitBlastUsageMap.clear();
}

const MAX_RECEIPT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED_RECEIPT_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

/**
 * Menerima payload split bill dari frontend, mengirimnya ke AI Service (FastAPI),
 * lalu menyimpan hasilnya di Database (Prisma) agar bisa dibagikan publik.
 */
export const calculateAndSaveSplitController = async (c: Context) => {
  try {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session || !session.user) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const payload = await c.req.json();

    // 1. Kirim request ke Receipt AI Service (Python)
    const response = await fetch(`${RECEIPT_AI_URL}/receipt/split`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": RECEIPT_AI_TOKEN,
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return c.json({ error: "Gagal menghitung di AI Service", details: errorData }, response.status as any);
    }

    const aiResult = await response.json();
    const data = aiResult.data;

    // 2. Simpan hasil ke Database untuk public sharing
    const savedSession = await SplitBillSessionRepository.createSession({
      userId: session.user.id,
      merchant: payload.merchant,
      totalAmount: data.total_amount,
      splitData: data.breakdown,
      summaryText: data.summary_text,
    });

    return c.json({
      status: "success",
      sessionId: savedSession.id,
      data: data,
    });
  } catch (error: any) {
    console.error("[SplitController] Error calculateAndSave:", error);
    return c.json({ error: "Internal Server Error" }, 500);
  }
};

/**
 * Proxy upload struk dari Frontend ke AI Service untuk di-scan (OCR).
 */
export const scanReceiptController = async (c: Context) => {
  try {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session || !session.user) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const formData = await c.req.formData();

    // Validasi file struk (tipe MIME & ukuran maksimal 5 MB)
    const uploadedEntry = formData.get("image") || formData.get("file");
    if (!(uploadedEntry instanceof File)) {
      return c.json({ error: "File struk wajib diunggah." }, 400);
    }
    if (uploadedEntry.size === 0 || uploadedEntry.size > MAX_RECEIPT_FILE_BYTES) {
      return c.json({ error: "Ukuran file struk tidak valid (maksimal 5 MB)." }, 400);
    }
    if (uploadedEntry.type && !ALLOWED_RECEIPT_MIME_TYPES.has(uploadedEntry.type.toLowerCase())) {
      return c.json({ error: "Format file tidak didukung. Gunakan JPG, PNG, WEBP, HEIC, atau PDF." }, 400);
    }

    // Receipt AI Service (FastAPI) membutuhkan field bernama 'image'
    const forwardForm = new FormData();
    forwardForm.append("image", uploadedEntry, uploadedEntry.name || "receipt.jpg");

    // Kirim formData (termasuk file) ke AI Service
    const response = await fetch(`${RECEIPT_AI_URL}/receipt/scan`, {
      method: "POST",
      headers: {
        "X-API-Key": RECEIPT_AI_TOKEN,
      },
      body: forwardForm,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return c.json({ error: "Gagal scan struk di AI Service", details: errorData }, response.status as any);
    }

    const aiResult = await response.json();
    return c.json(aiResult);
  } catch (error: any) {
    console.error("[SplitController] Error scanReceipt:", error);
    return c.json({ error: "Internal Server Error" }, 500);
  }
};

/**
 * Mengambil data Split Bill berdasarkan ID untuk halaman Share publik.
 */
export const getSharedSplitController = async (c: Context) => {
  try {
    const id = c.req.param("id");
    const session = await SplitBillSessionRepository.getSessionById(id);

    if (!session || !session.isPublic) {
      return c.json({ error: "Catatan tidak ditemukan atau privat" }, 404);
    }

    return c.json({ status: "success", data: session });
  } catch (error: any) {
    console.error("[SplitController] Error getSharedSplit:", error);
    return c.json({ error: "Internal Server Error" }, 500);
  }
};


/**
 * Blast pesan Split Bill via WA Bot (Kainest-GOWA)
 * Terikat ke SplitBillSession milik user yang sedang login (mencegah arbitrary spam relay).
 */
export const blastSplitBillController = async (c: Context) => {
  try {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session || !session.user) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const { sessionId, targetPhone } = await c.req.json();

    if (!sessionId || typeof sessionId !== "string" || !targetPhone || typeof targetPhone !== "string") {
      return c.json({ error: "ID sesi split bill dan nomor tujuan wajib diisi" }, 400);
    }
    if (!isValidWhatsAppRecipient(targetPhone)) {
      return c.json({ error: "Format nomor WhatsApp atau Group JID tidak valid" }, 400);
    }

    // Verifikasi kepemilikan SplitBillSession di database
    const splitSession = await SplitBillSessionRepository.getSessionById(sessionId.trim());
    if (!splitSession) {
      return c.json({ error: "Sesi split bill tidak ditemukan" }, 404);
    }
    if (splitSession.userId !== session.user.id) {
      return c.json({ error: "Anda tidak memiliki izin untuk mengirim tagihan ini" }, 403);
    }

    // Batasi kuota harian per user agar bot WA tidak disalahgunakan untuk spam
    const quota = checkAndConsumeSplitBlastQuota(session.user.id);
    if (!quota.allowed) {
      return c.json(
        { error: `Batas pengiriman blast split bill harian (${SPLIT_BLAST_DAILY_LIMIT}x/hari) telah tercapai.` },
        429
      );
    }

    // Bangun pesan secara deterministik di sisi server dari data sesi terverifikasi
    const messageToSend = buildSplitBlastMessage(splitSession);

    // Mengirim WA menggunakan fungsi bawaan GOWA terpusat
    await sendTextViaGowa(targetPhone.trim(), messageToSend);

    return c.json({ status: "success", message: "Blast dikirim!", remainingQuota: quota.remaining });
  } catch (error: any) {
    console.error("[SplitController] Error blast WA:", error);
    return c.json({ error: "Gagal mengirim WhatsApp" }, 500);
  }
};

/**
 * Mengambil riwayat Split Bill pengguna yang sedang login.
 */
export const getSplitHistoryController = async (c: Context) => {
  try {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session || !session.user) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const history = await SplitBillSessionRepository.getSessionsByUserId(session.user.id);

    return c.json({ status: "success", data: history });
  } catch (error: any) {
    console.error("[SplitController] Error getSplitHistory:", error);
    return c.json({ error: "Internal Server Error" }, 500);
  }
};
