import { noteRepository } from "../../data/NoteRepository.js";
import { Prisma } from "@prisma/client";
import { coupleRepository } from "../../../couple/data/CoupleRepository.js";

type NoteUpdateData = {
  title?: string;
  content?: Prisma.JsonValue;
  is_public?: boolean;
};

export const updateNoteUseCase = async (
  noteId: string,
  userId: string,
  coupleId: string | null,
  data: NoteUpdateData
) => {
  try {
    // 1. Verifikasi kepemilikan
    const note = await noteRepository.findNoteById(noteId);
    if (!note) {
      return { success: false, status: 404, message: "Note not found" };
    }
    // --- 3. LOGIKA KEAMANAN BARU ---
    const isAuthor = note.authorId === userId;
    const isPartnerEditor = Boolean(
      note.coupleId &&
      coupleId &&
      note.coupleId === coupleId &&
      note.partnerPermission === "EDITOR"
    );

    // JIKA BUKAN author DAN BUKAN partner editor, TOLAK
    if (!isAuthor && !isPartnerEditor) {
      return {
        success: false,
        status: 403,
        message: "You are not authorized to edit this note",
      };
    }

    // Hanya author asli yang boleh mengubah visibilitas publik (is_public)
    const sanitizedData: NoteUpdateData = { ...data };
    if (!isAuthor && "is_public" in sanitizedData) {
      delete sanitizedData.is_public;
    }
    // --- BATAS LOGIKA BARU ---

    // 2. Lakukan update
    const updatedNote = await noteRepository.updateNote(noteId, sanitizedData);
    return { success: true, data: updatedNote };
  } catch (error) {
    console.error(error);
    return { success: false, status: 500, message: "Failed to update note" };
  }
};
