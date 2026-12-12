// PM2: hanya worker GIS. Aplikasi utama tidak diubah.
//   pm2 start ecosystem.gis.config.js && pm2 save
module.exports = {
    apps: [{
        name: 'mediatech-gis-worker',
        script: 'workers/gisWorker.js',
        instances: 1,
        autorestart: true,
        max_memory_restart: '300M',
        kill_timeout: 20000,
        env: { NODE_ENV: 'production', GIS_SYNC_INTERVAL_MINUTES: '15' }
    }]
};
