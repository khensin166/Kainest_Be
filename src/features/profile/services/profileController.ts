// src\features\profile\services\profileController.ts
import { Context } from "hono";
import { getProfileUseCase } from "../domain/use-cases/GetProfileUseCase.js";
import { updateProfileUseCase } from "../domain/use-cases/UpdateProfileUseCase.js";
import { cloudinary } from "../../../infrastructure/cloud/cloudinaryClient.js";
import { profileRepository } from "../data/ProfileRepository.js";

const ALLOWED_UPLOAD_BASE_FOLDERS = new Set(["kainest_avatars", "kainest_notes"]);

/**
 * Ekstrak Cloudinary public_id dari URL Cloudinary resmi secara akurat
 * (mendukung folder bertingkat seperti `kainest_avatars/<userId>/<filename>`).
 */
export function extractCloudinaryPublicId(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") {
      return null;
    }
    const marker = "/image/upload/";
    const idx = parsed.pathname.indexOf(marker);
    if (idx === -1) return null;

    let afterUpload = parsed.pathname.slice(idx + marker.length);
    // Hapus segmen versi Cloudinary seperti v1710000000/ (dan transformasi sebelumnya jika ada)
    const versionMatch = afterUpload.match(/(?:^|\/)v\d+\/(.+)$/);
    if (versionMatch) {
      afterUpload = versionMatch[1];
    }
    // Decode & hapus ekstensi file terakhir
    const decoded = decodeURIComponent(afterUpload).replace(/^\/+/, "");
    if (!decoded || decoded.includes("..")) return null;
    return decoded.replace(/\.[^/.]+$/, "");
  } catch {
    return null;
  }
}

/**
 * Validasi bahwa avatarUrl berasal dari Cloudinary account resmi aplikasi
 * dan berada di bawah folder `kainest_avatars/` tanpa path traversal.
 */
export function isAllowedAvatarUrl(urlStr: string, cloudName?: string): boolean {
  try {
    if (urlStr.includes("..") || decodeURIComponent(urlStr).includes("..")) {
      return false;
    }
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") {
      return false;
    }
    if (cloudName && !parsed.pathname.startsWith(`/${cloudName}/`)) {
      return false;
    }
    const publicId = extractCloudinaryPublicId(urlStr);
    return Boolean(publicId && publicId.startsWith("kainest_avatars/"));
  } catch {
    return false;
  }
}

export const getProfileController = async (c: Context) => {
  const userId = c.get("userId");
  const result = await getProfileUseCase(userId);
  return c.json(result);
};

// --- MODIFIKASI DIMULAI DI SINI ---
export const updateProfileController = async (c: Context) => {
  const userId = c.get("userId");
  const body = await c.req.json();

  // Validasi avatarUrl jika dikirim: hanya terima URL Cloudinary resmi
  if (body.avatarUrl !== undefined && body.avatarUrl !== null && body.avatarUrl !== "") {
    if (
      typeof body.avatarUrl !== "string" ||
      !isAllowedAvatarUrl(body.avatarUrl, process.env.CLOUDINARY_CLOUD_NAME)
    ) {
      return c.json(
        { success: false, message: "URL avatar tidak valid. Gunakan unggahan foto profil resmi." },
        400
      );
    }
  }

  // --- Logika Hapus Foto Lama (Terisolasi per userId untuk mencegah Cloudinary IDOR) ---
  if (body.avatarUrl) {
    try {
      const currentProfileData = await profileRepository.getProfileByUserId(userId);
      const oldAvatarUrl = currentProfileData?.profile?.avatarUrl;

      if (oldAvatarUrl && oldAvatarUrl !== body.avatarUrl) {
        const publicId = extractCloudinaryPublicId(oldAvatarUrl);
        const ownedPrefix = `kainest_avatars/${userId}/`;

        // Safety check ketat: hanya hapus aset di dalam namespace folder milik user sendiri
        if (publicId && publicId.startsWith(ownedPrefix)) {
          console.log(`Menghapus foto lama milik user ${userId}: ${publicId}`);
          await cloudinary.uploader.destroy(publicId);
        }
      }
    } catch (err) {
      console.error("Gagal menghapus foto lama di Cloudinary:", err);
    }
  }

  const dataToUpdate = {
    name: body.name,
    displayName: body.displayName,
    avatarUrl: body.avatarUrl,
    phone_number: body.phone_number,
  };

  const result = await updateProfileUseCase(userId, dataToUpdate);
  return c.json(result);
};
// --- MODIFIKASI SELESAI ---

// --- Signed Cloudinary Upload dengan Folder Terisolasi per User ---
export const getUploadSignatureController = async (c: Context) => {
  try {
    const userId = c.get("userId");
    if (!userId) {
      return c.json({ success: false, message: "Unauthorized" }, 401);
    }

    const reqBody = await c.req.json().catch(() => ({} as any));
    const requestedFolder = typeof reqBody?.folder === "string" ? reqBody.folder.trim() : "kainest_avatars";
    const baseFolder = ALLOWED_UPLOAD_BASE_FOLDERS.has(requestedFolder)
      ? requestedFolder
      : "kainest_avatars";

    // Isolasi folder upload per userId agar ownership aset dapat diverifikasi saat destroy
    const signedFolder = `${baseFolder}/${userId}`;
    const timestamp = Math.round(new Date().getTime() / 1000);

    const paramsToSign = {
      timestamp,
      folder: signedFolder,
    };

    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!apiSecret) {
      throw new Error("CLOUDINARY_API_SECRET is not set");
    }

    const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

    return c.json({
      success: true,
      signature,
      timestamp,
      folder: signedFolder,
      apiKey: process.env.CLOUDINARY_API_KEY,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    });
  } catch (error) {
    console.error("Error generating upload signature:", error);
    return c.json(
      { success: false, message: "Failed to get upload signature" },
      500
    );
  }
};
