require('dotenv').config();
const tgModule = require('node-telegram-bot-api');
const TelegramBot = tgModule.default || tgModule;
const { Client } = require('@notionhq/client');
const { OpenAI } = require('openai');
const cron = require('node-cron');

// ==========================================
// 1. INISIALISASI API & KONEKSI
// ==========================================
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { polling: true });
const notion = new Client({ auth: process.env.NOTION_API_KEY });
const databaseId = process.env.NOTION_DATABASE_ID;

// Konfigurasi Khusus untuk 9router Pribadi Anda
const openai = new OpenAI({
    baseURL: process.env.NINEROUTER_BASE_URL, // Mengarah ke server 9router
    apiKey: process.env.NINEROUTER_API_KEY,   // Kunci otentikasi 9router
});

// ==========================================
// 2. COMMAND /start 
// ==========================================
bot.onText(/\/start/, (msg) => {
    bot.sendMessage(msg.chat.id, "🤖 Halo! Saya Asisten TPM Anda (Powered by 9router).\nKirimkan masalah atau tugas, dan saya akan merapikannya ke Notion!");
});

// ==========================================
// 3. ENGINE UTAMA (9router Parser -> Notion)
// ==========================================
// ==========================================
// ENGINE UTAMA: Simpan Teks & File/Gambar Pendukung ke Notion
// ==========================================
// ==========================================
// ENGINE UTAMA: Tangani Teks, Single File, & Album Foto
// ==========================================
// Kita buat penampung sementara untuk grup media (album) agar tidak duplikat
const mediaGroupBuffer = {};

bot.on('message', async (msg) => {
    const chatId = msg.chat.id;

    if (msg.text && msg.text.startsWith('/')) return;

    const hasPhoto = msg.photo && msg.photo.length > 0;
    const hasDocument = msg.document !== undefined;
    const hasText = msg.caption || msg.text;

    if (!hasPhoto && !hasDocument && !hasText) return;

    // Jika pesan ini bagian dari Album (Media Group)
    if (msg.media_group_id) {
        if (!mediaGroupBuffer[msg.media_group_id]) {
            mediaGroupBuffer[msg.media_group_id] = {
                chatId: chatId,
                fileUrls: [],
                caption: msg.caption || "Task dari Lampiran Album",
                timer: null
            };
        }

        // Masukkan file ke penampung grup
        if (hasPhoto) {
            const photo = msg.photo[msg.photo.length - 1];
            const fileLink = await bot.getFileLink(photo.file_id);
            mediaGroupBuffer[msg.media_group_id].fileUrls.push({
                name: `image-${Date.now()}-${mediaGroupBuffer[msg.media_group_id].fileUrls.length + 1}.jpg`,
                url: fileLink
            });
        }

        // Tunggu 1.5 detik agar semua foto dalam 1 album terkumpul sebelum diproses ke Notion
        clearTimeout(mediaGroupBuffer[msg.media_group_id].timer);
        mediaGroupBuffer[msg.media_group_id].timer = setTimeout(async () => {
            const groupData = mediaGroupBuffer[msg.media_group_id];
            delete mediaGroupBuffer[msg.media_group_id];
            await processAndSaveToNotion(groupData.chatId, groupData.caption, groupData.fileUrls);
        }, 1500);

        return; // Hentikan eksekusi agar tidak langsung diproses satuan
    }

    // Jika pesan tunggal (bukan album)
    let fileUrls = [];
    let taskTitle = "";

    if (hasPhoto) {
        const photo = msg.photo[msg.photo.length - 1];
        const fileLink = await bot.getFileLink(photo.file_id);
        fileUrls.push({ name: `image-${Date.now()}.jpg`, url: fileLink });
        taskTitle = msg.caption || "Task dari Lampiran Gambar";
    } else if (hasDocument) {
        const doc = msg.document;
        const fileLink = await bot.getFileLink(doc.file_id);
        fileUrls.push({ name: doc.file_name || `document-${Date.now()}`, url: fileLink });
        taskTitle = msg.caption || `Task dari File: ${doc.file_name}`;
    } else if (hasText) {
        taskTitle = msg.text;
    }

    await processAndSaveToNotion(chatId, taskTitle, fileUrls);
});

// Fungsi pembantu untuk memproses AI & simpan ke Notion (supaya kode lebih bersih)
async function processAndSaveToNotion(chatId, rawText, fileUrls) {
    const processingMsg = await bot.sendMessage(chatId, "⏳ Menyimpan tugas dan lampiran ke Notion...");

    try {
        const currentTime = new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
        const systemPrompt = `
        Anda adalah asisten Technical Program Manager. Buatkan format JSON dari teks berikut: "${rawText}"
        Waktu server saat ini (WIB): ${currentTime}
        
        Aturan kolom JSON:
        - "title": Judul tugas yang padat dan jelas.
        - "source": Pilih HANYA SATU (JIRA, TS_REPORT, EXTERNAL, UAT, MANUAL).
        - "priority": Pilih HANYA SATU (LOW, NORMAL, HIGH, CRITICAL). 
        - "assignee": Nama orang yang ditugaskan. Kosongkan ("") jika tidak disebutkan.
        - "tags": Array of string (misal: ["frontend", "bug"]).
        - "due_date": Format ISO 8601 (YYYY-MM-DDTHH:mm:ss.000+07:00). Kosongkan ("") jika tidak ada.
        `;

        const response = await openai.chat.completions.create({
            model: "ag/gemini-3-flash-agent", // Sesuaikan dengan model yang aktif di 9router Anda
            messages: [{ role: "system", content: systemPrompt }]
        });

        let aiResponse = response.choices[0].message.content;
        aiResponse = aiResponse.replace(/```json/g, "").replace(/```/g, "").trim();
        const taskData = JSON.parse(aiResponse);

        const notionProperties = {
            "Name": { title: [{ text: { content: taskData.title } }] },
            "Source": { select: { name: taskData.source } },
            "Status": { status: { name: "To-do" } },
            "Priority": { select: { name: taskData.priority } }
        };

        if (taskData.assignee && taskData.assignee !== "") {
            notionProperties["Assignee"] = { rich_text: [{ text: { content: taskData.assignee } }] };
        }

        if (taskData.tags && taskData.tags.length > 0) {
            notionProperties["Tags"] = { multi_select: taskData.tags.map(tag => ({ name: tag })) };
        }

        if (taskData.due_date && taskData.due_date !== "") {
            notionProperties["Due Date"] = { date: { start: taskData.due_date } };
        }

        if (fileUrls.length > 0) {
            notionProperties["Attachment"] = {
                files: fileUrls.map(f => ({
                    name: f.name,
                    external: { url: f.url }
                }))
            };
        }

        await fetch(`https://api.notion.com/v1/pages`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                'Notion-Version': '2022-06-28',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                parent: { database_id: databaseId },
                properties: notionProperties
            })
        });

        const replyText = `Tugas & Lampiran Tersimpan!\n\nJudul: ${taskData.title}\nPrioritas: ${taskData.priority}\nSumber: ${taskData.source}\nJumlah Lampiran: ${fileUrls.length} file`;

        await bot.editMessageText(replyText, {
            chat_id: chatId,
            message_id: processingMsg.message_id
        });

    } catch (error) {
        console.error("Error Detail Lampiran:", error);
        bot.editMessageText("❌ Gagal menyimpan tugas atau lampiran ke Notion.", {
            chat_id: chatId,
            message_id: processingMsg.message_id
        });
    }
}

// ==========================================
// 4. COMMAND /today (Tarik Jadwal Hari Ini)
// ==========================================
// ==========================================
// 4. COMMAND /today (Tarik Jadwal via Native Fetch)
// ==========================================
bot.onText(/\/today/, async (msg) => {
    const chatId = msg.chat.id;
    bot.sendMessage(chatId, "⏳ Mengambil jadwal Anda dari Notion...");

    try {
        // Dapatkan tanggal hari ini format YYYY-MM-DD (Zona WIB)
        const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

        // Tembak API Notion Langsung (Bypass SDK)
        const response = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                'Notion-Version': '2022-06-28', // Versi API Notion yang stabil
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                filter: {
                    and: [
                        {
                            property: "Status",
                            status: {
                                does_not_equal: "Done"
                            }
                        },
                        {
                            property: "Due Date",
                            date: {
                                on_or_before: todayDate
                            }
                        }
                    ]
                },
                sorts: [
                    { property: "Priority", direction: "descending" },
                    { property: "Due Date", direction: "ascending" }
                ]
            })
        });

        const data = await response.json();

        // Cek jika API Notion menolak request kita
        if (!response.ok) {
            console.error("Notion API Error:", data);
            bot.sendMessage(chatId, `❌ Gagal mengambil data: ${data.message}`);
            return;
        }

        const tasks = data.results;

        if (!tasks || tasks.length === 0) {
            bot.sendMessage(chatId, "🎉 Tidak ada tugas yang tertunda atau harus dikerjakan hari ini. *Clear!*", { parse_mode: 'Markdown' });
            return;
        }

        let message = `📅 **Tugas Tertunda & Hari Ini (${todayDate})**\n\n`;

        tasks.forEach((task, index) => {
            const pageId = task.id; // ID unik halaman di Notion untuk keperluan update
            const title = task.properties["Name"]?.title[0]?.text?.content || "Tanpa Judul";
            const priority = task.properties["Priority"]?.select?.name || "-";
            const assignee = task.properties["Assignee"]?.rich_text[0]?.text?.content || "Belum ada PIC";
            const dueDate = task.properties["Due Date"]?.date?.start ? task.properties["Due Date"].date.start.split('T')[0] : "-";

            const alert = (priority === 'CRITICAL' || priority === 'HIGH') ? '🚨' : '🔹';

            let message = `${index + 1}. ${alert} *${title}*\n`;
            message += `   ⏰ Tenggat: ${dueDate} | 👤 PIC: ${assignee}\n`;

            // Kirim pesan per tugas agar masing-masing memiliki tombol interaktif sendiri
            bot.sendMessage(chatId, message, {
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "✅ Tandai Selesai (Done)", callback_data: `done_${pageId}` }
                        ]
                    ]
                }
            });
        });

        bot.sendMessage(chatId, message, { parse_mode: 'Markdown' });

    } catch (error) {
        console.error("Error Detail /today:", error);
        bot.sendMessage(chatId, "❌ Gagal mengambil data. Cek log terminal.");
    }
});

// ==========================================
// 5. CRON JOB (Pengingat Otomatis Harian)
// ==========================================
// Jadwal: Setiap Hari Senin-Jumat Jam 09:00 Pagi WIB
// Format Cron: Menit Jam Tanggal Bulan Hari
cron.schedule('0 9 * * 1-5', async () => {
    const masterChatId = process.env.TELEGRAM_MASTER_CHAT_ID;

    if (!masterChatId) {
        console.log("⚠️ Pengingat batal berjalan: TELEGRAM_MASTER_CHAT_ID belum diatur di .env");
        return;
    }

    console.log("⏰ Menjalankan pengingat otomatis harian...");
    bot.sendMessage(masterChatId, "🌅 Selamat pagi TPM! Memeriksa agenda harian Anda di Notion...");

    try {
        const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

        // Tembak API Notion Langsung
        const response = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                'Notion-Version': '2022-06-28',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                filter: {
                    and: [
                        { property: "Status", status: { does_not_equal: "Done" } },
                        { property: "Due Date", date: { on_or_before: todayDate } }
                    ]
                },
                sorts: [
                    { property: "Priority", direction: "descending" }
                ]
            })
        });

        const data = await response.json();
        const tasks = data.results;

        if (!tasks || tasks.length === 0) {
            bot.sendMessage(masterChatId, "🎉 Selamat! Tidak ada tugas kritis yang tertunda hari ini. *Have a great day!*", { parse_mode: 'Markdown' });
            return;
        }

        let message = `🔔 **REMINDER HARIAN (${todayDate})**\nBerikut adalah tugas yang harus diselesaikan atau ditagih hari ini:\n\n`;

        tasks.forEach((task, index) => {
            const pageId = task.id; // ID unik halaman di Notion untuk keperluan update
            const title = task.properties["Name"]?.title[0]?.text?.content || "Tanpa Judul";
            const priority = task.properties["Priority"]?.select?.name || "-";
            const assignee = task.properties["Assignee"]?.rich_text[0]?.text?.content || "Belum ada PIC";
            const dueDate = task.properties["Due Date"]?.date?.start ? task.properties["Due Date"].date.start.split('T')[0] : "-";

            const alert = (priority === 'CRITICAL' || priority === 'HIGH') ? '🚨' : '🔹';

            let message = `${index + 1}. ${alert} *${title}*\n`;
            message += `   ⏰ Tenggat: ${dueDate} | 👤 PIC: ${assignee}\n`;

            // Kirim pesan per tugas agar masing-masing memiliki tombol interaktif sendiri
            bot.sendMessage(chatId, message, {
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "✅ Tandai Selesai (Done)", callback_data: `done_${pageId}` }
                        ]
                    ]
                }
            });
        });

        bot.sendMessage(masterChatId, message, { parse_mode: 'Markdown' });

    } catch (error) {
        console.error("Error Cron Job:", error);
        bot.sendMessage(masterChatId, "❌ Gagal menarik reminder otomatis dari Notion.");
    }
}, {
    scheduled: true,
    timezone: "Asia/Jakarta"
});

// ==========================================
// 6. EVENT HANDLER UNTUK TOMBOL INTERAKTIF (Callback Query)
// ==========================================
// ==========================================
// 6. EVENT HANDLER UNTUK TOMBOL INTERAKTIF (Callback Query)
// ==========================================
// ==========================================
// 6. EVENT HANDLER UNTUK TOMBOL INTERAKTIF (Callback Query)
// ==========================================
bot.on('callback_query', async (callbackQuery) => {
    const msg = callbackQuery.message;
    const data = callbackQuery.data;
    const chatId = msg.chat.id;
    const messageId = msg.message_id;

    if (data.startsWith('done_')) {
        const pageId = data.replace('done_', '');

        // 1. WAJIB DI AWAL: Langsung jawab Telegram agar ID query tidak kedaluwarsa (>3 detik)
        try {
            await bot.answerCallbackQuery(callbackQuery.id, {
                text: "⏳ Sedang memproses ke Notion...",
                show_alert: false
            });
        } catch (e) {
            // Abaikan jika error karena timeout kecil, lanjut proses Notion
        }

        // 2. Ubah sementara teks pesan di Telegram
        await bot.editMessageText(`⏳ *Memproses penyelesaian tugas...*\n${msg.text}`, {
            chat_id: chatId,
            message_id: messageId,
            parse_mode: 'Markdown'
        });

        try {
            // 3. Tembak API Notion untuk mengubah Status menjadi "Done"
            const response = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                    'Notion-Version': '2022-06-28',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    properties: {
                        "Status": {
                            status: { name: "Done" }
                        }
                    }
                })
            });

            if (response.ok) {
                const originalTitle = msg.text.split('\n')[0];

                await bot.editMessageText(`✅ ~~${originalTitle}~~ \n_Status: Selesai (Done) 🎉_`, {
                    chat_id: chatId,
                    message_id: messageId,
                    parse_mode: 'Markdown'
                });
            } else {
                const errData = await response.json();
                console.error("Gagal update Notion:", errData);

                await bot.editMessageText(`❌ *Gagal memperbarui ke Notion!*\n${msg.text}`, {
                    chat_id: chatId,
                    message_id: messageId,
                    parse_mode: 'Markdown'
                });
            }

        } catch (error) {
            console.error("Error Callback Query:", error);
            bot.editMessageText(`❌ *Terjadi kesalahan sistem saat menghubungi Notion.*\n${msg.text}`, {
                chat_id: chatId,
                message_id: messageId,
                parse_mode: 'Markdown'
            });
        }
    }
});

// ==========================================
// 7. FITUR LANJUTAN: /critical, /pic, DAN /cari
// ==========================================

// A. Command /critical (Filter tugas prioritas CRITICAL)
bot.onText(/\/critical/, async (msg) => {
    const chatId = msg.chat.id;
    bot.sendMessage(chatId, "🚨 Menyaring tugas kritis (CRITICAL)...");
    try {
        const res = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                filter: { and: [{ property: "Status", status: { does_not_equal: "Done" } }, { property: "Priority", select: { equals: "CRITICAL" } }] }
            })
        });
        const data = await res.json();
        if (!data.results || data.results.length === 0) return bot.sendMessage(chatId, "🎉 Aman! Tidak ada tugas dengan status CRITICAL.");

        let text = "🚨 **DAFTAR TUGAS CRITICAL**\n\n";
        data.results.forEach((t, i) => {
            const title = t.properties["Name"]?.title[0]?.text?.content || "-";
            const pic = t.properties["Assignee"]?.rich_text[0]?.text?.content || "-";
            text += `${i + 1}. *${title}* (PIC: ${pic})\n`;
        });
        bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
    } catch (e) { bot.sendMessage(chatId, "❌ Gagal mengambil data critical."); }
});

// B. Command /pic [Nama] (Filter berdasarkan PIC)
bot.onText(/\/pic (.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const targetPic = match[1].trim();
    bot.sendMessage(chatId, `👤 Mencari tugas untuk PIC: *${targetPic}*...`, { parse_mode: 'Markdown' });
    try {
        const res = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                filter: { and: [{ property: "Status", status: { does_not_equal: "Done" } }, { property: "Assignee", rich_text: { contains: targetPic } }] }
            })
        });
        const data = await res.json();
        if (!data.results || data.results.length === 0) return bot.sendMessage(chatId, `🎉 Tidak ada tugas aktif untuk ${targetPic}.`);

        let text = `👤 **TUGAS UNTUK: ${targetPic.toUpperCase()}**\n\n`;
        data.results.forEach((t, i) => {
            const title = t.properties["Name"]?.title[0]?.text?.content || "-";
            const prio = t.properties["Priority"]?.select?.name || "-";
            text += `${i + 1}. *${title}* [${prio}]\n`;
        });
        bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
    } catch (e) { bot.sendMessage(chatId, "❌ Gagal memfilter PIC."); }
});

// C. Command /cari [keyword] (Pencarian cepat judul tugas)
bot.onText(/\/cari (.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const keyword = match[1].trim();
    bot.sendMessage(chatId, `🔍 Mencari kata kunci: *${keyword}*...`, { parse_mode: 'Markdown' });
    try {
        const res = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                filter: { property: "Name", title: { contains: keyword } }
            })
        });
        const data = await res.json();
        if (!data.results || data.results.length === 0) return bot.sendMessage(chatId, `🔍 Tidak ditemukan tugas dengan kata kunci "${keyword}".`);

        let text = `🔍 **HASIL PENCARIAN: "${keyword}"**\n\n`;
        data.results.forEach((t, i) => {
            const title = t.properties["Name"]?.title[0]?.text?.content || "-";
            const status = t.properties["Status"]?.status?.name || "-";
            const prio = t.properties["Priority"]?.select?.name || "-";
            text += `${i + 1}. *${title}*\n   Status: ${status} | Prioritas: ${prio}\n\n`;
        });
        bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
    } catch (e) { bot.sendMessage(chatId, "❌ Gagal melakukan pencarian."); }
});

console.log("🚀 TPM Command Center Bot (9router) sedang berjalan...");
