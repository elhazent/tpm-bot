require('dotenv').config();
const { OpenAI } = require('openai');

async function listModels() {
    console.log("🔍 Mengecek daftar model yang tersedia di server 9router Anda...\n");

    try {
        // Inisialisasi koneksi ke 9router menggunakan standar OpenAI SDK
        const openai = new OpenAI({
            baseURL: process.env.NINEROUTER_BASE_URL, 
            apiKey: process.env.NINEROUTER_API_KEY,   
        });

        // Memanggil endpoint /v1/models (Standar OpenAI API)
        const response = await openai.models.list();

        if (response.data && response.data.length > 0) {
            console.log("✅ MODEL YANG TERSEDIA DI 9ROUTER ANDA:");
            console.log("----------------------------------------------------------------");
            response.data.forEach(model => {
                console.log(`👉 ${model.id}`);
            });
            console.log("----------------------------------------------------------------");
            console.log("Silakan copy salah satu nama model di atas dan paste ke dalam index.js (di bagian model: '...')");
        } else {
            console.log("⚠️ Server merespons, tetapi tidak ada model yang dikonfigurasi di 9router Anda.");
        }

    } catch (error) {
        console.error("❌ Gagal mengambil daftar model.");
        console.error("Pastikan server 9router sedang berjalan (menyala) dan NINEROUTER_BASE_URL di .env sudah benar.");
        console.error("Detail Error:", error.message);
    }
}

listModels();
