// lib/api/hasilWa.mjs
//
// Kirim hasil lab per worksheet dari SiLAKES (HasilWaPacer): SiLAKES yang mengatur jeda antar
// pasien; bot hanya mengirim dan melaporkan balik berhasil/gagal per pesan (ref = id pesan di
// SiLAKES) supaya status di halaman worksheet hidup. Kunci X-API-Key sama dengan outreach.
import axios from "axios";
import { delay } from "../helper/delay.mjs";
import { client } from "../whatsapp/client.mjs";
import { enqueueInteractive } from "../queue/index.mjs";
import { WA_FOOTER } from "../whatsapp/footer.mjs";
import { typeBeforeSend } from "../whatsapp/typing.mjs";
import { phoneOf } from "./outreach.mjs";

const url = () => `${process.env.LARAVEL_API_BASE_URL}/hasil-wa/sent`;
const replyUrl = () => `${process.env.LARAVEL_API_BASE_URL}/hasil-wa/reply`;
const headers = () => ({ "X-API-Key": process.env.INTERNAL_API_KEY || "" });

/** Dipanggil worker setelah hasil terkirim, atau gagal permanen. */
export async function reportHasilSent(item, result) {
  if (!item?.ref) return;
  const payload = {
    ref: Number(item.ref),
    status: result.ok ? "sent" : "failed",
    stage: item.kind === "hasil-confirm" ? "confirm" : "result",
    message_id: result.messageId || null,
    poll_message_id: result.pollMessageId || null,
    error: result.error || null,
  };
  for (let i = 1; i <= 3; i++) {
    try {
      await axios.post(url(), payload, { headers: headers(), timeout: 10000 });
      return;
    } catch (error) {
      const status = error.response?.status;
      console.error(`⚠️ Laporan kirim hasil gagal (percobaan ${i}/3):`, status || error.message);
      if (status && status < 500) return;
      if (i < 3) await delay(2000 * i);
    }
  }
}

// ---------- Jawaban konfirmasi pasien (Ya/Tidak) ----------
// Bot hanya menyaring pesan pendek yang diawali kata ya/tidak (termasuk "iyaaa", "yaa", "y",
// "enggi", "nggih", "gak", "bukan"); keputusan akhir & pencocokan pasien ada di SiLAKES
// (HasilWaAnswer + nomor pengirim / pesan yang dikutip / polling).
const squeeze = (w) => w.replace(/(.)\1+/g, "$1");
const ANSWER_WORDS = new Set(["y", "ya", "iya", "iy", "iye", "ye", "yes", "yup", "yups", "ok", "oke", "okey", "okay", "benar", "betul", "bener", "betol",
  "leres", "engi", "enghi", "egi", "ngih", "ngeh", "nggih", "inggih", "ingih", "nggeh", "siap", "sip", "iyah", "yah", "tidak", "tdk", "tak", "gak", "ga",
  "ngak", "nggak", "enggak", "engak", "ngga", "nga", "gk", "g", "no", "nope", "bukan", "bkn", "salah", "ndak", "nda", "enjek", "enje", "enjak",
  "bunten", "botten", "mboten", "boten", "jangan", "ora"].map(squeeze));

export function looksLikeHasilAnswer(text) {
  const t = (text || "").trim().toLowerCase();
  if (!t || t.length > 60 || t.startsWith("#")) return false;
  const first = t.split(/[^a-z]+/).filter(Boolean)[0];
  return !!first && ANSWER_WORDS.has(squeeze(first));
}

async function postReply(payload) {
  try {
    const { data } = await axios.post(replyUrl(), payload, { headers: headers(), timeout: 10000 });
    return data?.data || null;
  } catch (error) {
    console.error("⚠️ Jawaban konfirmasi hasil gagal diteruskan:", error.response?.status || error.message);
    return null;
  }
}

function sendAck(chatId, text) {
  if (!text || !chatId) return;
  enqueueInteractive(async () => {
    await typeBeforeSend(chatId, text);
    return client.sendMessage(chatId, text + WA_FOOTER);
  }).catch((error) => console.error("❌ Gagal mengirim balasan konfirmasi:", error.message || error));
}

/** Jawaban teks. true = memang jawaban konfirmasi hasil (alur lain tidak perlu memproses). */
export async function handleHasilText(message) {
  if (message.from.endsWith("@g.us") || !looksLikeHasilAnswer(message.body)) return false;
  let quotedId = null;
  if (message.hasQuotedMsg) {
    try {
      const quoted = await message.getQuotedMessage();
      if (quoted?.fromMe) quotedId = quoted.id?._serialized || null;
    } catch {
      // pesan kutipan bisa sudah terhapus; cocokkan lewat nomor saja
    }
  }
  const phone = await phoneOf(message.from);
  const data = await postReply({ type: "text", phone, quoted_message_id: quotedId, text: message.body });
  console.log(`📥 Jawaban teks konfirmasi hasil dari ...${String(phone || message.from).slice(-4)}: ${data?.matched ? "cocok" : "bukan jawaban hasil"}`);
  if (!data?.matched) return false;
  sendAck(message.from, data.ack);
  return true;
}

/**
 * Jawaban polling. true = polling konfirmasi hasil (bukan polling ajakan Prolanis).
 * whatsapp-web.js sering tidak punya pesan induk polling (sendMessage bot ini kerap resolve tanpa
 * id), sehingga fromMe/nama pilihan bisa kosong. Karena itu tidak disyaratkan: nomor pemilih +
 * urutan pilihan (0 = "Ya, benar", 1 = "Tidak") tetap diteruskan; SiLAKES hanya mencocokkan bila
 * nomor itu memang sedang ditanya konfirmasi hasil.
 */
export async function handleHasilVote(vote) {
  try {
    const parent = vote.parentMessage;
    if (parent?.fromMe === false) return false;
    const parentId = parent?.id?._serialized || vote.parentMsgKey?._serialized || null;
    const picked = vote.selectedOptions?.[0];
    if (!picked) return false; // pilihan dihapus
    const phone = await phoneOf(vote.voter);
    const data = await postReply({
      type: "poll",
      phone,
      parent_message_id: parentId,
      option: picked.name || "",
      option_index: /^\d+$/.test(String(picked.localId ?? "")) ? Number(picked.localId) : null,
    });
    console.log(`📥 Polling konfirmasi hasil dari ...${String(phone || vote.voter).slice(-4)}: ${data?.matched ? "cocok" : "bukan polling hasil"}`);
    if (!data?.matched) return false;
    sendAck(phone ? `${phone}@c.us` : vote.voter, data.ack);
    return true;
  } catch (error) {
    console.error("❌ Gagal memproses polling konfirmasi hasil:", error.message || error);
    return false;
  }
}
