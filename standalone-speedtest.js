/**
 * Standalone Speedtest Server (Ookla-Style UI)
 * Usage: node standalone-speedtest.js [port]
 * Example: node standalone-speedtest.js 3500
 */

const express = require('express');
const path = require('path');
const app = express();

const PORT = process.argv[2] || process.env.SPEEDTEST_PORT || 3500;

// Set EJS view engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Static files
app.use(express.static(path.join(__dirname, 'public')));

// Mount Speedtest router
const speedtestRouter = require('./routes/speedtest');
app.use('/api/speedtest', speedtestRouter);

// Main Speedtest Page Route
app.get('/', (req, res) => {
    res.render('public/speedtest');
});

app.get('/speedtest', (req, res) => {
    res.render('public/speedtest');
});

// Start Server
app.listen(PORT, '0.0.0.0', () => {
    console.log('\n======================================================');
    console.log(`🚀 OOKLA-STYLE SPEEDTEST SERVER IS RUNNING!`);
    console.log(`🌐 Local Access:    http://localhost:${PORT}`);
    console.log(`📡 Network Access:  http://0.0.0.0:${PORT}`);
    console.log('======================================================\n');
});
