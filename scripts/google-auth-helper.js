const { google } = require('googleapis');
const readline = require('readline');

/**
 * Script ini membantu mendapatkan Refresh Token untuk Google Drive menggunakan OAuth2.
 * Jalankan dengan perintah: node scripts/google-auth-helper.js
 */

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});

async function getRefreshToken() {
    console.log('\n🚀 [Google OAuth2 Helper] Memulai proses otorisasi...\n');

    const clientId = await new Promise(resolve => rl.question('1. Masukkan Client ID: ', resolve));
    const clientSecret = await new Promise(resolve => rl.question('2. Masukkan Client Secret: ', resolve));
    
    // Redirect URI harus sesuai dengan yang didaftarkan di Google Cloud Console
    // Jika menggunakan Desktop app, biasanya 'urn:ietf:wg:oauth:2.0:oob' atau http://localhost
    const redirectUri = 'http://localhost:3000'; 

    const oauth2Client = new google.auth.OAuth2(
        clientId,
        clientSecret,
        redirectUri
    );

    const authUrl = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/drive.file'],
        prompt: 'consent' // Memaksa munculnya refresh token
    });

    console.log('\n🔑 [Langkah Berikutnya]');
    console.log('Buka URL berikut di browser kamu, login, lalu setelah diarahkan ke localhost/halaman error,');
    console.log('COPY kode verifikasi (atau parameter "code" di URL) ke sini.');
    console.log('\nURL Otorisasi:\n', authUrl);

    const code = await new Promise(resolve => rl.question('\n3. Masukkan Kode Verifikasi (pasti berawal dari 4/): ', resolve));
    
    try {
        const { tokens } = await oauth2Client.getToken(code);
        console.log('\n🎯 [BERHASIL!]');
        console.log('----------------------------------------------------');
        console.log('Refresh Token kamu adalah:');
        console.log('\x1b[32m%s\x1b[0m', tokens.refresh_token);
        console.log('----------------------------------------------------');
        console.log('\nSimpan token ini di pengaturan Backup Google Drive di dashboard.\n');
    } catch (error) {
        console.error('\n❌ Gagal mendapatkan token:', error.message);
    } finally {
        rl.close();
    }
}

getRefreshToken();
