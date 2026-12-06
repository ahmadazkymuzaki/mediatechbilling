import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: true, // Izinkan akses dari IP Network
    port: 5173,
    // Izinkan akses dari domain public (Cloudflare Tunnel/DDNS)
    allowedHosts: [
      'zte.mediatechdigital.net',
      'all' // Atau gunakan 'all' / true jika ingin mengizinkan semua domain
    ]
  }
})