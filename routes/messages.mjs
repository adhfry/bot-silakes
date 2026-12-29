// routes/messages.mjs
import { apiRes } from "../utils/apiRes.mjs";
import pkg from "whatsapp-web.js";
import { sendChatWA, sendChatWAMedia, sendGroupChatWA, sendGroupChatWAMedia } from "../lib/whatsapp/sender.mjs";
import { revokeMessages } from "../lib/whatsapp/revoke.mjs";
import { sweepJaspel } from "../lib/whatsapp/jaspelPrivacy.mjs";
import { enqueueNotification } from "../lib/queue/index.mjs";

const { MessageMedia } = pkg;

/** Pesan + tautan unduhan lampiran (cadangan bila lampiran tidak bisa dikirim). */
export function withLink(message, url) {
  return `${message}\n\nSurat (PDF): ${url}`;
}

export const descriptors = [
  {
    method: "post",
    path: "/v1/api/wa/send-chat-message",
    description: "Kirim pesan ke satu nomor; media_url (opsional) = lampiran, pesan jadi keterangannya",
    handler: async (req, res) => {
      const { to, lane, media_url: mediaUrl, media_filename: mediaFilename, text_after: textAfter } = req.body || {};
      const message = req.body?.message || "";
      // report 'hasil' + ref: kirim hasil lab per worksheet, berhasil/gagal dilaporkan balik ke SiLAKES.
      const report = req.body?.report === "hasil" && req.body?.ref ? { ref: String(req.body.ref), report: "hasil" } : {};
      // Pesan boleh kosong bila ada lampiran (kirim berkas saja).
      if (!to || (!message && !mediaUrl)) {
        return apiRes(res, { status: "error", message: "Missing 'to' or 'message'", statusCode: 400 });
      }
      let result = null;
      if (mediaUrl) {
        try {
          const media = await MessageMedia.fromUrl(mediaUrl, { unsafeMime: true, filename: mediaFilename });
          if (mediaFilename) media.filename = mediaFilename;
          result = await sendChatWAMedia(to, message, media, { lane, link: mediaUrl, textAfter: textAfter === true, ...report });
        } catch (error) {
          // Lampiran gagal diunduh: teks + tautan tetap sampai.
          console.error("❌ Gagal mengunduh lampiran, kirim teks + tautan:", error.message);
          result = await sendChatWA(to, withLink(message, mediaUrl), { lane, ...report });
        }
      }
      result = result || (await sendChatWA(to, message, { lane, ...report }));
      if (!result) {
        return apiRes(res, { status: "error", message: "Gagal mengirim pesan ke nomor tujuan", statusCode: 500 });
      }
      return apiRes(res, {
        status: "success",
        message: "Pesan berhasil dimasukkan ke antrean pengiriman",
        statusCode: 200,
      });
    },
  },
  {
    method: "post",
    path: "/v1/api/wa/send-hasil-confirm",
    description: "Kirim hasil per worksheet, tahap konfirmasi: teks (dijawab YA/TIDAK; polling opsional); terkirim/gagal dilaporkan ke SiLAKES",
    handler: async (req, res) => {
      const { to, message, poll, ref } = req.body || {};
      const options = Array.isArray(poll?.options) ? poll.options.map(String).slice(0, 12) : [];
      if (!to || !message || !ref) {
        return apiRes(res, { status: "error", message: "Missing 'to', 'message' atau 'ref'", statusCode: 400 });
      }
      const queued = await enqueueNotification({
        kind: "hasil-confirm",
        to: String(to).replace(/\D+/g, ""),
        message,
        poll: poll?.question && options.length >= 2 ? { question: String(poll.question).slice(0, 255), options } : null,
        ref: String(ref),
        report: "hasil",
        lane: "bulk",
      });
      if (!queued) {
        return apiRes(res, { status: "error", message: "Gagal memasukkan pesan ke antrean", statusCode: 500 });
      }
      return apiRes(res, { status: "success", message: "Pertanyaan konfirmasi masuk antrean pengiriman", statusCode: 200 });
    },
  },
  {
    method: "post",
    path: "/v1/api/wa/send-chat-group-message",
    description: "Kirim pesan ke grup; media_url (opsional) = lampiran, pesan jadi keterangannya",
    handler: async (req, res) => {
      const { to, lane, media_url: mediaUrl, media_filename: mediaFilename, text_after: textAfter } = req.body || {};
      const message = req.body?.message || "";
      if (!to || (!message && !mediaUrl)) {
        return apiRes(res, { status: "error", message: "Missing 'to' or 'message'", statusCode: 400 });
      }
      let result = null;
      if (mediaUrl) {
        try {
          const media = await MessageMedia.fromUrl(mediaUrl, { unsafeMime: true, filename: mediaFilename });
          if (mediaFilename) media.filename = mediaFilename;
          result = await sendGroupChatWAMedia(to, message, media, { lane, link: mediaUrl, textAfter: textAfter === true });
        } catch (error) {
          // Lampiran gagal diunduh: teks + tautan tetap sampai ke grup.
          console.error("❌ Gagal mengunduh lampiran grup, kirim teks + tautan:", error.message);
          result = await sendGroupChatWA(to, withLink(message, mediaUrl), { lane });
        }
      }
      result = result || (await sendGroupChatWA(to, message, { lane }));
      if (!result) {
        return apiRes(res, { status: "error", message: "Gagal mengirim pesan ke grup tujuan", statusCode: 500 });
      }
      return apiRes(res, {
        status: "success",
        message: "Pesan berhasil dimasukkan ke antrean pengiriman",
        statusCode: 200,
      });
    },
  },
  {
    method: "post",
    path: "/v1/api/wa/revoke-messages",
    description: "Tarik pesan bot yang memuat semua kata kunci contains[] (min. 2); everyone bawaan true, false = hapus untuk bot",
    handler: async (req, res) => {
      const { contains, everyone, since_minutes: sinceMinutes } = req.body || {};
      if (!Array.isArray(contains) || contains.length < 2) {
        return apiRes(res, { status: "error", message: "Wajib: contains[] minimal 2 kata kunci", statusCode: 400 });
      }
      try {
        const data = await revokeMessages({ contains, everyone: everyone !== false, sinceMinutes: Number(sinceMinutes) || 2880 });
        return apiRes(res, { status: "success", message: "Selesai", statusCode: 200, data });
      } catch (error) {
        return apiRes(res, { status: "error", message: error.message || String(error), statusCode: 500 });
      }
    },
  },
  {
    method: "post",
    path: "/v1/api/wa/jaspel-sweep",
    description: "Sapu bersih: semua chat tentang jaspel dihapus untuk bot (hapus untuk saya)",
    handler: async (req, res) => {
      const data = await sweepJaspel();
      return apiRes(res, { status: "success", message: "Pesan jaspel diantrekan untuk dihapus", statusCode: 200, data });
    },
  },
];
