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

const openai = new OpenAI({
    baseURL: process.env.NINEROUTER_BASE_URL,
    apiKey: process.env.NINEROUTER_API_KEY,
});

// ==========================================
// 2. FUNGSI UTAMA: Helper Format Tampilan Task
// ==========================================
async function sendFormattedTaskMessage(chatId, task) {
    const pageId = task.id;
    const title = task.properties["Name"]?.title[0]?.text?.content || "Tanpa Judul";
    const source = task.properties["Source"]?.select?.name || "MANUAL";
    const status = task.properties["Status"]?.status?.name || "To-do";
    const priority = task.properties["Priority"]?.select?.name || "NORMAL";
    const assignee = task.properties["Assignee"]?.rich_text[0]?.text?.content || "Belum ada PIC";
    const rawDueDate = task.properties["Due Date"]?.date?.start;
    const dueDate = rawDueDate ? rawDueDate.split('T')[0] : "Tanpa Tenggat";

    let prioIcon = '🔹';
    if (priority === 'CRITICAL') prioIcon = '🔴';
    else if (priority === 'HIGH') prioIcon = '🟠';
    else if (priority === 'NORMAL') prioIcon = '🟡';
    else if (priority === 'LOW') prioIcon = '🟢';

    let taskMessage = `${prioIcon} *${title}*\n`;
    taskMessage += `🏷️ Sumber: \`${source}\` | Status: \`${status}\` | Prioritas: \`${priority}\`\n`;
    taskMessage += `👤 PIC: ${assignee} | ⏰ Tenggat: ${dueDate}`;

    // Tentukan tombol dinamis berdasarkan status task
    let inlineKeyboard = [];
    if (status === 'To-do') {
        inlineKeyboard = [
            [
                { text: "⏳ In Progress", callback_data: `inprogress_${pageId}` },
                { text: "✅ Done", callback_data: `done_${pageId}` }
            ]
        ];
    } else if (status === 'In progress' || status === 'In Progress') {
        inlineKeyboard = [
            [
                { text: "✅ Done", callback_data: `done_${pageId}` }
            ]
        ];
    }

    await bot.sendMessage(chatId, taskMessage, {
        parse_mode: 'Markdown',
        reply_markup: {
            inline_keyboard: inlineKeyboard
        }
    });
}

// ==========================================
// 3. COMMAND /start 
// ==========================================
bot.onText(/\/start/, (msg) => {
    bot.sendMessage(msg.chat.id, "🤖 Halo! Saya Asisten TPM Anda (Powered by 9router).\nKirimkan masalah, daftar tugas, atau perintah update, dan saya akan mengurusnya ke Notion!");
});

// ==========================================
// 4. ENGINE UTAMA: Tangani Pesan Masuk (Smart Router: Update vs Create)
// ==========================================
const mediaGroupBuffer = {};

bot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const text = msg.text;

    if (text && text.startsWith('/')) return;

    const hasPhoto = msg.photo && msg.photo.length > 0;
    const hasDocument = msg.document !== undefined;
    const hasText = text !== undefined;

    if (!hasPhoto && !hasDocument && !hasText) return;

    // A. CEK APAKAH INI PERINTAH UPDATE TASK?
    if (hasText && !hasPhoto && !hasDocument) {
        const lowerText = text.toLowerCase();
        const isUpdateIntent = lowerText.startsWith('update') || lowerText.startsWith('ubah') || lowerText.startsWith('ganti') || lowerText.includes('jadi done') || lowerText.includes('menjadi done');

        if (isUpdateIntent) {
            await handleUpdateTask(chatId, text);
            return;
        }
    }

    // B. JIKA BAGIAN DARI ALBUM (MEDIA GROUP)
    if (msg.media_group_id) {
        if (!mediaGroupBuffer[msg.media_group_id]) {
            mediaGroupBuffer[msg.media_group_id] = {
                chatId: chatId,
                fileUrls: [],
                caption: msg.caption || "Task dari Lampiran Album",
                timer: null
            };
        }

        if (hasPhoto) {
            const photo = msg.photo[msg.photo.length - 1];
            const fileLink = await bot.getFileLink(photo.file_id);
            mediaGroupBuffer[msg.media_group_id].fileUrls.push({
                name: `image-${Date.now()}-${mediaGroupBuffer[msg.media_group_id].fileUrls.length + 1}.jpg`,
                url: fileLink
            });
        }

        clearTimeout(mediaGroupBuffer[msg.media_group_id].timer);
        mediaGroupBuffer[msg.media_group_id].timer = setTimeout(async () => {
            const groupData = mediaGroupBuffer[msg.media_group_id];
            delete mediaGroupBuffer[msg.media_group_id];
            await processAndSaveToNotion(groupData.chatId, groupData.caption, groupData.fileUrls);
        }, 1500);

        return;
    }

    // C. JIKA PESAN TUNGGAL ATAU DAFTAR TUGAS (BATCH / SATUAN)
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
        taskTitle = text;
    }

    await processAndSaveToNotion(chatId, taskTitle, fileUrls);
});

// ==========================================
// 5. FUNGSI PENDUKUNG: Create & Batch Save to Notion
// ==========================================
// ==========================================
// 4. FUNGSI PENDUKUNG: Create & Batch Save to Notion (Safe & Support File)
// ==========================================
async function processAndSaveToNotion(chatId, rawText, fileUrls) {
    const processingMsg = await bot.sendMessage(chatId, "⏳ Memproses tugas dengan AI & menyimpan ke Notion...");

    try {
        // Sanitasi teks input untuk menghindari karakter aneh yang memicu Cloudflare WAF
        const cleanText = rawText.replace(/['"\\`]/g, " ");
        const currentTime = new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });

        const systemPrompt = `
        Analisis teks berikut dan ubah menjadi Array JSON tugas:
        "${cleanText}"
        Waktu WIB: ${currentTime}
        
        Format JSON wajib:
        [
          {
            "title": "Judul tugas singkat dan jelas",
            "source": "Pilih HANYA SATU (JIRA, TS_REPORT, EXTERNAL, UAT, MANUAL)",
            "priority": "Pilih HANYA SATU (LOW, NORMAL, HIGH, CRITICAL)",
            "assignee": "Nama PIC jika ada, atau kosongkan ('')",
            "due_date": "Format ISO 8601 jika ada, atau kosongkan ('')"
          }
        ]
        `;

        const response = await openai.chat.completions.create({
            model: "ag/gemini-3-flash-agent",
            messages: [{ role: "system", content: systemPrompt }]
        });

        let aiResponse = response.choices[0].message.content;
        aiResponse = aiResponse.replace(/```json/g, "").replace(/```/g, "").trim();

        let tasksArray = JSON.parse(aiResponse);
        if (!Array.isArray(tasksArray)) {
            tasksArray = [tasksArray];
        }

        let savedCount = 0;
        const totalTasks = tasksArray.length;

        for (const taskData of tasksArray) {
            const notionProperties = {
                "Name": { title: [{ text: { content: taskData.title || "Tanpa Judul" } }] },
                "Source": { select: { name: taskData.source || "MANUAL" } },
                "Status": { status: { name: "To-do" } },
                "Priority": { select: { name: taskData.priority || "NORMAL" } }
            };

            if (taskData.assignee && taskData.assignee !== "") {
                notionProperties["Assignee"] = { rich_text: [{ text: { content: taskData.assignee } }] };
            }

            if (taskData.due_date && taskData.due_date !== "") {
                notionProperties["Due Date"] = { date: { start: taskData.due_date } };
            }

            // Memasukkan kembali lampiran file/gambar ke task pertama jika ada
            if (fileUrls.length > 0 && savedCount === 0) {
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

            savedCount++;
        }

        await bot.editMessageText(`✅ Berhasil menyimpan *${savedCount} dari ${totalTasks} tugas* ke Notion!\n\n_📌 Info: Seluruh task telah selesai diinfokan._ 🎉`, {
            chat_id: chatId,
            message_id: processingMsg.message_id,
            parse_mode: 'Markdown'
        });

    } catch (error) {
        console.error("Error Detail Batch Tasks:", error);
        bot.editMessageText("❌ Gagal memproses daftar tugas ke Notion.", {
            chat_id: chatId,
            message_id: processingMsg.message_id
        });
    }
}

// ==========================================
// 6. FUNGSI PENDUKUNG: AI Update Task Handler
// ==========================================
async function handleUpdateTask(chatId, text) {
    const processingMsg = await bot.sendMessage(chatId, "🤖 AI sedang menganalisis perubahan task...");

    try {
        const currentTime = new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });

        const systemPrompt = `
        Anda adalah asisten Technical Program Manager. Analisis perintah teks berikut untuk memperbarui task di Notion:
        "${text}"
        Waktu server saat ini (WIB): ${currentTime}
        
        TUGAS ANDA:
        Kembalikan HANYA format JSON tunggal dengan struktur berikut:
        {
          "search_keyword": "Kata kunci judul task yang ingin dicari",
          "updates": {
            "status": "Status baru ('To-do', 'In progress', 'Done'). Kosongkan ('') jika tidak diubah.",
            "assignee": "Nama PIC baru. Kosongkan ('') jika tidak diubah.",
            "priority": "Prioritas baru ('LOW', 'NORMAL', 'HIGH', 'CRITICAL'). Kosongkan ('') jika tidak diubah.",
            "due_date": "Due date format ISO 8601 (YYYY-MM-DDTHH:mm:ss.000+07:00). Kosongkan ('') jika tidak diubah."
          }
        }
        `;

        const response = await openai.chat.completions.create({
            model: "ag/gemini-3-flash-agent",
            messages: [{ role: "system", content: systemPrompt }]
        });

        let aiResponse = response.choices[0].message.content;
        aiResponse = aiResponse.replace(/```json/g, "").replace(/```/g, "").trim();
        const updateIntent = JSON.parse(aiResponse);

        if (!updateIntent.search_keyword) {
            await bot.editMessageText("❌ AI tidak dapat menemukan judul task yang dimaksud.", { chat_id: chatId, message_id: processingMsg.message_id });
            return;
        }

        const searchRes = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                'Notion-Version': '2022-06-28',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                filter: {
                    property: "Name",
                    title: { contains: updateIntent.search_keyword }
                }
            })
        });

        const searchData = await searchRes.json();
        const tasks = searchData.results;

        if (!tasks || tasks.length === 0) {
            await bot.editMessageText(`🔍 Tidak ditemukan task dengan kata kunci *"${updateIntent.search_keyword}"*.`, { chat_id: chatId, message_id: processingMsg.message_id, parse_mode: 'Markdown' });
            return;
        }

        const targetTask = tasks[0];
        const pageId = targetTask.id;
        const taskTitle = targetTask.properties["Name"]?.title[0]?.text?.content || "Tanpa Judul";
        const up = updateIntent.updates;

        const notionProperties = {};
        let summaryChanges = [];

        if (up.status && up.status !== "") {
            notionProperties["Status"] = { status: { name: up.status } };
            summaryChanges.push(`• Status ➡️ ${up.status}`);
        }

        if (up.assignee && up.assignee !== "") {
            notionProperties["Assignee"] = { rich_text: [{ text: { content: up.assignee } }] };
            summaryChanges.push(`• PIC ➡️ ${up.assignee}`);
        }

        if (up.priority && up.priority !== "") {
            notionProperties["Priority"] = { select: { name: up.priority } };
            summaryChanges.push(`• Prioritas ➡️ ${up.priority}`);
        }

        if (up.due_date && up.due_date !== "") {
            notionProperties["Due Date"] = { date: { start: up.due_date } };
            summaryChanges.push(`• Tenggat ➡️ ${up.due_date.split('T')[0]}`);
        }

        if (Object.keys(notionProperties).length === 0) {
            await bot.editMessageText(`⚠️ Tidak ada perubahan properti yang jelas pada perintah Anda untuk task *"${taskTitle}"*.`, { chat_id: chatId, message_id: processingMsg.message_id, parse_mode: 'Markdown' });
            return;
        }

        const updateRes = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
            method: 'PATCH',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                'Notion-Version': '2022-06-28',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ properties: notionProperties })
        });

        if (updateRes.ok) {
            let replyMessage = `✅ **Berhasil Memperbarui Task!**\n\n📌 *${taskTitle}*\n\nPerubahan:\n` + summaryChanges.join('\n');
            await bot.editMessageText(replyMessage, {
                chat_id: chatId,
                message_id: processingMsg.message_id,
                parse_mode: 'Markdown'
            });
        } else {
            await bot.editMessageText(`❌ Gagal memperbarui task ke Notion.`, { chat_id: chatId, message_id: processingMsg.message_id });
        }

    } catch (error) {
        console.error("Error AI Update:", error);
        await bot.editMessageText("❌ Terjadi kesalahan saat memproses perintah update.", { chat_id: chatId, message_id: processingMsg.message_id });
    }
}

// ==========================================
// 1. COMMAND /today
// ==========================================
bot.onText(/\/today/, async (msg) => {
    const chatId = msg.chat.id;
    const processingMsg = await bot.sendMessage(chatId, "⏳ Mengambil jadwal hari ini dari Notion...");

    try {
        const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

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
                    { property: "Priority", direction: "descending" },
                    { property: "Due Date", direction: "ascending" }
                ]
            })
        });

        const data = await response.json();
        const tasks = data.results;

        if (!tasks || tasks.length === 0) {
            await bot.editMessageText("🎉 Tidak ada tugas tertunda untuk hari ini. *Clear!*", {
                chat_id: chatId,
                message_id: processingMsg.message_id,
                parse_mode: 'Markdown'
            });
            return;
        }

        await bot.editMessageText(`📅 **AGENDA HARI INI (${todayDate})**\nTotal: ${tasks.length} tugas\n`, {
            chat_id: chatId,
            message_id: processingMsg.message_id,
            parse_mode: 'Markdown'
        });

        for (const task of tasks) {
            await sendFormattedTaskMessage(chatId, task);
        }

        await bot.sendMessage(chatId, `✅ *Info:* Seluruh task hari ini sudah dilampirkan. 🎉`, { parse_mode: 'Markdown' });

    } catch (error) {
        console.error("Error /today:", error);
        bot.sendMessage(chatId, "❌ Gagal mengambil data jadwal hari ini.");
    }
});

// ==========================================
// 2. COMMAND /task (Grouping Berdasarkan Tanggal)
// ==========================================
bot.onText(/\/task/, async (msg) => {
    const chatId = msg.chat.id;
    const processingMsg = await bot.sendMessage(chatId, "⏳ Mengambil seluruh tugas aktif...");

    try {
        const response = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                'Notion-Version': '2022-06-28',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                filter: { property: "Status", status: { does_not_equal: "Done" } },
                sorts: [
                    { property: "Due Date", direction: "ascending" },
                    { property: "Priority", direction: "descending" }
                ]
            })
        });

        const data = await response.json();
        const tasks = data.results;

        if (!tasks || tasks.length === 0) {
            await bot.editMessageText("🎉 Tidak ada tugas aktif saat ini. *Semua Clear!*", {
                chat_id: chatId,
                message_id: processingMsg.message_id,
                parse_mode: 'Markdown'
            });
            return;
        }

        const groupedByDate = {};
        const noDateTasks = [];

        tasks.forEach((task) => {
            const rawDueDate = task.properties["Due Date"]?.date?.start;
            const dueDate = rawDueDate ? rawDueDate.split('T')[0] : null;

            if (dueDate) {
                if (!groupedByDate[dueDate]) groupedByDate[dueDate] = [];
                groupedByDate[dueDate].push(task);
            } else {
                noDateTasks.push(task);
            }
        });

        const sortedDates = Object.keys(groupedByDate).sort();

        await bot.editMessageText(`📋 **SELURUH TUGAS AKTIF (NOT DONE)**\nTotal: ${tasks.length} tugas\n`, {
            chat_id: chatId,
            message_id: processingMsg.message_id,
            parse_mode: 'Markdown'
        });

        for (const dateStr of sortedDates) {
            await bot.sendMessage(chatId, `📅 *Tenggat: ${dateStr}*`, { parse_mode: 'Markdown' });
            for (const task of groupedByDate[dateStr]) {
                await sendFormattedTaskMessage(chatId, task);
            }
        }

        if (noDateTasks.length > 0) {
            await bot.sendMessage(chatId, `📌 *Tanpa Tenggat Waktu (No Due Date)*`, { parse_mode: 'Markdown' });
            for (const task of noDateTasks) {
                await sendFormattedTaskMessage(chatId, task);
            }
        }

        await bot.sendMessage(chatId, `✅ *Info:* Seluruh task yang belum done sudah dilampirkan. 🎉`, { parse_mode: 'Markdown' });

    } catch (error) {
        console.error("Error /task:", error);
        await bot.editMessageText("❌ Gagal memproses data tugas.", {
            chat_id: chatId,
            message_id: processingMsg.message_id
        });
    }
});

// ==========================================
// CRON JOB (Pengingat Otomatis Jam 09:00 Pagi & 17:00 Sore WIB)
// ==========================================
// Pola '0 9,17 * * 1-5' berarti berjalan setiap Senin-Jumat pada pukul 09:00 dan 17:00
cron.schedule('0 0,17 * * 1-5', async () => {
    const masterChatId = process.env.TELEGRAM_MASTER_CHAT_ID;
    if (!masterChatId) return;

    console.log("⏰ Menjalankan pengingat otomatis terjadwal (09:00 / 17:00)...");

    try {
        const now = new Date();
        const todayDate = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
        const currentTime = now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });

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
                sorts: [{ property: "Priority", direction: "descending" }]
            })
        });

        const data = await response.json();
        const tasks = data.results;

        if (!tasks || tasks.length === 0) return;

        await bot.sendMessage(masterChatId, `🔔 **REMINDER HARIAN (${currentTime} WIB)**\nTerdapat ${tasks.length} tugas aktif hingga hari ini:`, { parse_mode: 'Markdown' });

        for (const task of tasks) {
            await sendFormattedTaskMessage(masterChatId, task);
        }

        await bot.sendMessage(masterChatId, `✅ *Info:* Seluruh task reminder sudah dilampirkan.`, { parse_mode: 'Markdown' });

    } catch (error) {
        console.error("Error Cron Job:", error);
    }
}, {
    scheduled: true,
    timezone: "Asia/Jakarta"
});

// ==========================================
// 4. COMMAND /critical, /pic, /cari
// ==========================================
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
        if (!data.results || data.results.length === 0) return bot.sendMessage(chatId, "🎉 Aman! Tidak ada tugas CRITICAL.");

        await bot.sendMessage(chatId, `🚨 **DAFTAR TUGAS CRITICAL (${data.results.length})**`);
        for (const task of data.results) {
            await sendFormattedTaskMessage(chatId, task);
        }
        await bot.sendMessage(chatId, `✅ *Info:* Seluruh task critical sudah dilampirkan.`, { parse_mode: 'Markdown' });
    } catch (e) { bot.sendMessage(chatId, "❌ Gagal mengambil data critical."); }
});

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

        await bot.sendMessage(chatId, `👤 **TUGAS UNTUK: ${targetPic.toUpperCase()} (${data.results.length})**`);
        for (const task of data.results) {
            await sendFormattedTaskMessage(chatId, task);
        }
        await bot.sendMessage(chatId, `✅ *Info:* Seluruh task untuk PIC ${targetPic} sudah dilampirkan.`, { parse_mode: 'Markdown' });
    } catch (e) { bot.sendMessage(chatId, "❌ Gagal memfilter PIC."); }
});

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

        await bot.sendMessage(chatId, `🔍 **HASIL PENCARIAN: "${keyword}" (${data.results.length})**`);
        for (const task of data.results) {
            await sendFormattedTaskMessage(chatId, task);
        }
        await bot.sendMessage(chatId, `✅ *Info:* Hasil pencarian selesai dilampirkan.`, { parse_mode: 'Markdown' });
    } catch (e) { bot.sendMessage(chatId, "❌ Gagal melakukan pencarian."); }
});


// ==========================================
// EVENT HANDLER TOMBOL INTERAKTIF (Callback)
// ==========================================
bot.on('callback_query', async (callbackQuery) => {
    const msg = callbackQuery.message;
    const data = callbackQuery.data;
    const chatId = msg.chat.id;
    const messageId = msg.message_id;

    if (data.startsWith('done_') || data.startsWith('inprogress_')) {
        const isDone = data.startsWith('done_');
        const pageId = data.replace('done_', '').replace('inprogress_', '');
        const targetStatus = isDone ? "Done" : "In progress";

        try {
            await bot.answerCallbackQuery(callbackQuery.id, { text: `⏳ Memperbarui ke ${targetStatus}...`, show_alert: false });
        } catch (e) { }

        try {
            const response = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
                method: 'PATCH',
                headers: {
                    'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
                    'Notion-Version': '2022-06-28',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    properties: { "Status": { status: { name: targetStatus } } }
                })
            });

            if (response.ok) {
                // Ambil judul task asli dari baris pertama pesan (membersihkan format emoji/bold jika ada)
                const originalTitleLine = msg.text.split('\n')[0];
                const cleanTitle = originalTitleLine.replace(/^[🔴🟠🟡🟢🔹]\s*\*/, '').replace(/\*$/, '');

                if (isDone) {
                    await bot.editMessageText(`✅ ~~${originalTitleLine}~~ \n_Status: Selesai (Done) 🎉_`, {
                        chat_id: chatId,
                        message_id: messageId,
                        parse_mode: 'Markdown'
                    });
                } else {
                    await bot.editMessageText(`${originalTitleLine} \n_Status: Diperbarui menjadi In Progress ⏳_`, {
                        chat_id: chatId,
                        message_id: messageId,
                        parse_mode: 'Markdown'
                    });
                }

                // Kirim informasi konfirmasi tambahan setelah proses selesai
                const statusInfoText = isDone ? "selesai (Done)" : "In Progress";
                await bot.sendMessage(chatId, `📌 Task *"${cleanTitle}"* sudah berhasil di ubah menjadi ${statusInfoText}. 🎉`, { parse_mode: 'Markdown' });

            } else {
                await bot.editMessageText(`❌ *Gagal memperbarui status ke Notion!*`, {
                    chat_id: chatId,
                    message_id: messageId,
                    parse_mode: 'Markdown'
                });
            }
        } catch (error) {
            console.error("Error Callback:", error);
        }
    }
});

console.log("🚀 TPM Command Center Bot (9router) berjalan sempurna dengan format rapi!");