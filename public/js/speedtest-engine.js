/**
 * Ookla-Inspired Speedtest Engine & Gauge Visualizer
 */
(function () {
    'use strict';

    // State Variables
    let isRunning = false;
    let gaugeCanvas, gaugeCtx;
    let graphCanvas, graphCtx;

    let currentSpeed = 0;
    let targetSpeed = 0;
    let maxGaugeValue = 1000;

    let graphData = [];
    let activeTestType = 'idle'; // 'ping', 'download', 'upload', 'idle'

    // Results
    let resultPing = 0;
    let resultJitter = 0;
    let resultDownload = 0;
    let resultUpload = 0;

    // DOM Elements
    let startBtn, startBtnWrapper, gaugeReadout, gaugeSpeedVal, gaugeSpeedUnit, gaugeTestType;
    let valPing, valJitter, valDownload, valUpload;
    let cardPing, cardJitter, cardDownload, cardUpload;
    let clientIpEl, clientIspEl, serverNameEl, serverLocEl;

    document.addEventListener('DOMContentLoaded', () => {
        initDOMReferences();
        initCanvases();
        fetchClientServerInfo();
        startAnimationLoop();

        if (startBtn) {
            startBtn.addEventListener('click', startSpeedTest);
        }
    });

    function initDOMReferences() {
        startBtn = document.getElementById('startBtn');
        startBtnWrapper = document.getElementById('startBtnWrapper');
        gaugeReadout = document.getElementById('gaugeReadout');
        gaugeSpeedVal = document.getElementById('gaugeSpeedVal');
        gaugeSpeedUnit = document.getElementById('gaugeSpeedUnit');
        gaugeTestType = document.getElementById('gaugeTestType');

        valPing = document.getElementById('valPing');
        valJitter = document.getElementById('valJitter');
        valDownload = document.getElementById('valDownload');
        valUpload = document.getElementById('valUpload');

        cardPing = document.getElementById('cardPing');
        cardJitter = document.getElementById('cardJitter');
        cardDownload = document.getElementById('cardDownload');
        cardUpload = document.getElementById('cardUpload');

        clientIpEl = document.getElementById('clientIp');
        clientIspEl = document.getElementById('clientIsp');
        serverNameEl = document.getElementById('serverName');
        serverLocEl = document.getElementById('serverLoc');

        gaugeCanvas = document.getElementById('gaugeCanvas');
        graphCanvas = document.getElementById('graphCanvas');
    }

    function initCanvases() {
        if (!gaugeCanvas || !graphCanvas) return;

        // Scale canvases for Retina/HighDPI displays
        const dpr = window.devicePixelRatio || 1;

        gaugeCanvas.width = 380 * dpr;
        gaugeCanvas.height = 380 * dpr;
        gaugeCtx = gaugeCanvas.getContext('2d');
        gaugeCtx.scale(dpr, dpr);

        const graphRect = graphCanvas.getBoundingClientRect();
        graphCanvas.width = (graphRect.width || 800) * dpr;
        graphCanvas.height = (graphRect.height || 100) * dpr;
        graphCtx = graphCanvas.getContext('2d');
        graphCtx.scale(dpr, dpr);
    }

    /**
     * Fetch IP and Server Location Metadata
     */
    async function fetchClientServerInfo() {
        try {
            const res = await fetch('/api/speedtest/ip');
            const data = await res.json();
            if (clientIpEl) clientIpEl.textContent = data.clientIp || '127.0.0.1';
            if (clientIspEl) clientIspEl.textContent = data.isp || 'Local Network';
            if (serverNameEl) serverNameEl.textContent = data.server?.name || 'MediaTech Server';
            if (serverLocEl) serverLocEl.textContent = data.server?.location || 'Indonesia';
        } catch (e) {
            console.warn('Unable to fetch IP info:', e);
        }
    }

    /**
     * Main Speedtest Controller
     */
    async function startSpeedTest() {
        if (isRunning) return;
        isRunning = true;

        // UI Reset
        if (startBtnWrapper) startBtnWrapper.style.display = 'none';
        if (gaugeReadout) gaugeReadout.classList.add('active');

        resetCards();
        graphData = [];
        targetSpeed = 0;
        currentSpeed = 0;

        try {
            // 1. PING & JITTER
            setActiveCard('ping');
            if (gaugeTestType) gaugeTestType.textContent = 'MENGUKUR LATENSI...';
            const pingResults = await testPingAndJitter();
            resultPing = pingResults.ping;
            resultJitter = pingResults.jitter;
            if (valPing) valPing.textContent = resultPing.toFixed(1);
            if (valJitter) valJitter.textContent = resultJitter.toFixed(1);

            // 2. DOWNLOAD
            setActiveCard('download');
            if (gaugeTestType) gaugeTestType.textContent = 'UNDUH (DOWNLOAD)';
            resultDownload = await testDownloadSpeed();
            if (valDownload) valDownload.textContent = resultDownload.toFixed(2);

            // 3. UPLOAD
            setActiveCard('upload');
            if (gaugeTestType) gaugeTestType.textContent = 'UNGGAH (UPLOAD)';
            resultUpload = await testUploadSpeed();
            if (valUpload) valUpload.textContent = resultUpload.toFixed(2);

            // Send telemetry
            saveTelemetry();

        } catch (err) {
            console.error('Speedtest encountered error:', err);
        } finally {
            // Finish
            isRunning = false;
            activeTestType = 'idle';
            targetSpeed = 0;

            setTimeout(() => {
                if (gaugeReadout) gaugeReadout.classList.remove('active');
                if (startBtnWrapper) {
                    startBtnWrapper.style.display = 'block';
                    const goText = startBtnWrapper.querySelector('.go-text');
                    const goSub = startBtnWrapper.querySelector('.go-subtext');
                    if (goText) goText.textContent = 'ULANG';
                    if (goSub) goSub.textContent = 'MULAI LAGI';
                }
                clearCardHighlights();
            }, 1000);
        }
    }

    function resetCards() {
        if (valPing) valPing.textContent = '--';
        if (valJitter) valJitter.textContent = '--';
        if (valDownload) valDownload.textContent = '--';
        if (valUpload) valUpload.textContent = '--';
        clearCardHighlights();
    }

    function setActiveCard(type) {
        clearCardHighlights();
        activeTestType = type;
        if (type === 'ping' && cardPing) { cardPing.classList.add('active'); if (cardJitter) cardJitter.classList.add('active'); }
        if (type === 'download' && cardDownload) cardDownload.classList.add('active');
        if (type === 'upload' && cardUpload) cardUpload.classList.add('active');
    }

    function clearCardHighlights() {
        if (cardPing) cardPing.classList.remove('active');
        if (cardJitter) cardJitter.classList.remove('active');
        if (cardDownload) cardDownload.classList.remove('active');
        if (cardUpload) cardUpload.classList.remove('active');
    }

    /**
     * Measure Ping & Jitter over 12 samples
     */
    async function testPingAndJitter() {
        const pingTimes = [];
        const count = 12;

        for (let i = 0; i < count; i++) {
            const start = performance.now();
            try {
                await fetch('/api/speedtest/ping?t=' + Date.now(), { cache: 'no-store' });
                const elapsed = performance.now() - start;
                pingTimes.push(elapsed);

                // Update live ping value on card in real-time
                const currentAvg = pingTimes.reduce((a, b) => a + b, 0) / pingTimes.length;
                if (valPing) valPing.textContent = currentAvg.toFixed(1);

                if (pingTimes.length > 1) {
                    let jSum = 0;
                    for (let k = 1; k < pingTimes.length; k++) {
                        jSum += Math.abs(pingTimes[k] - pingTimes[k - 1]);
                    }
                    if (valJitter) valJitter.textContent = (jSum / (pingTimes.length - 1)).toFixed(1);
                }
            } catch (e) { }
            await new Promise(r => setTimeout(r, 60));
        }

        if (pingTimes.length === 0) return { ping: 0, jitter: 0 };

        // Sort & take median half to eliminate spikes
        pingTimes.sort((a, b) => a - b);
        const validSamples = pingTimes.slice(1, pingTimes.length - 1);

        const avgPing = validSamples.reduce((sum, v) => sum + v, 0) / validSamples.length;

        // Calculate Jitter (average difference between consecutive pings)
        let jitterSum = 0;
        for (let i = 1; i < validSamples.length; i++) {
            jitterSum += Math.abs(validSamples[i] - validSamples[i - 1]);
        }
        const jitter = validSamples.length > 1 ? jitterSum / (validSamples.length - 1) : 0;

        return { ping: avgPing, jitter: jitter };
    }

    /**
     * Multi-threaded Download Test
     */
    function testDownloadSpeed() {
        return new Promise((resolve) => {
            const concurrency = 4;
            const testDurationMs = 8000;
            const startTime = performance.now();
            let totalBytes = 0;
            let speedSamples = [];

            const xhrList = [];
            let isTestActive = true;

            const updateInterval = setInterval(() => {
                const elapsedSec = (performance.now() - startTime) / 1000;
                if (elapsedSec > 0.3) {
                    const currentMbps = (totalBytes * 8) / (elapsedSec * 1000000);
                    targetSpeed = currentMbps;
                    if (valDownload) valDownload.textContent = currentMbps < 10 ? currentMbps.toFixed(2) : currentMbps.toFixed(1);
                    speedSamples.push(currentMbps);
                    graphData.push(currentMbps);
                }

                if (performance.now() - startTime >= testDurationMs) {
                    cleanup();
                }
            }, 60);

            function startStream() {
                if (!isTestActive) return;
                const xhr = new XMLHttpRequest();
                xhr.open('GET', '/api/speedtest/download?size=35&t=' + Math.random(), true);
                xhr.responseType = 'arraybuffer';

                let lastLoaded = 0;
                xhr.onprogress = (e) => {
                    if (!isTestActive) return;
                    const diff = e.loaded - lastLoaded;
                    totalBytes += diff;
                    lastLoaded = e.loaded;
                };

                xhr.onload = () => {
                    if (isTestActive) startStream(); // repeat if finished
                };

                xhr.onerror = () => {
                    if (isTestActive) startStream();
                };

                xhr.send();
                xhrList.push(xhr);
            }

            for (let i = 0; i < concurrency; i++) {
                startStream();
            }

            function cleanup() {
                isTestActive = false;
                clearInterval(updateInterval);
                xhrList.forEach(xhr => xhr.abort());

                // Calculate final average download speed discarding initial warmup
                const validSamples = speedSamples.slice(Math.floor(speedSamples.length * 0.2));
                const finalMbps = validSamples.length > 0
                    ? validSamples.reduce((a, b) => a + b, 0) / validSamples.length
                    : targetSpeed;

                targetSpeed = finalMbps;
                resolve(finalMbps);
            }
        });
    }

    /**
     * Multi-threaded Upload Test
     */
    function testUploadSpeed() {
        return new Promise((resolve) => {
            const concurrency = 4;
            const testDurationMs = 8000;
            const startTime = performance.now();
            let totalBytesUploaded = 0;
            let speedSamples = [];

            // Generate 2MB payload blob in RAM
            const chunk = new Uint8Array(2 * 1024 * 1024);
            for (let i = 0; i < chunk.length; i += 4096) chunk[i] = Math.floor(Math.random() * 256);
            const blobPayload = new Blob([chunk]);

            const xhrList = [];
            let isTestActive = true;

            const updateInterval = setInterval(() => {
                const elapsedSec = (performance.now() - startTime) / 1000;
                if (elapsedSec > 0.3) {
                    const currentMbps = (totalBytesUploaded * 8) / (elapsedSec * 1000000);
                    targetSpeed = currentMbps;
                    if (valUpload) valUpload.textContent = currentMbps < 10 ? currentMbps.toFixed(2) : currentMbps.toFixed(1);
                    speedSamples.push(currentMbps);
                    graphData.push(currentMbps);
                }

                if (performance.now() - startTime >= testDurationMs) {
                    cleanup();
                }
            }, 60);

            function startUploadStream() {
                if (!isTestActive) return;
                const xhr = new XMLHttpRequest();
                xhr.open('POST', '/api/speedtest/upload?t=' + Math.random(), true);

                let lastUploaded = 0;
                xhr.upload.onprogress = (e) => {
                    if (!isTestActive) return;
                    const diff = e.loaded - lastUploaded;
                    totalBytesUploaded += diff;
                    lastUploaded = e.loaded;
                };

                xhr.onload = () => {
                    if (isTestActive) startUploadStream();
                };

                xhr.onerror = () => {
                    if (isTestActive) startUploadStream();
                };

                xhr.send(blobPayload);
                xhrList.push(xhr);
            }

            for (let i = 0; i < concurrency; i++) {
                startUploadStream();
            }

            function cleanup() {
                isTestActive = false;
                clearInterval(updateInterval);
                xhrList.forEach(xhr => xhr.abort());

                const validSamples = speedSamples.slice(Math.floor(speedSamples.length * 0.2));
                const finalMbps = validSamples.length > 0
                    ? validSamples.reduce((a, b) => a + b, 0) / validSamples.length
                    : targetSpeed;

                targetSpeed = finalMbps;
                resolve(finalMbps);
            }
        });
    }

    function saveTelemetry() {
        try {
            fetch('/api/speedtest/telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ping: resultPing,
                    jitter: resultJitter,
                    download: resultDownload,
                    upload: resultUpload,
                    ip: clientIpEl ? clientIpEl.textContent : ''
                })
            });
        } catch (e) { }
    }

    /**
     * 60 FPS Render Loop for Gauge Needle & Real-time Graph
     */
    function startAnimationLoop() {
        function render() {
            // Smooth needle physics easing
            currentSpeed += (targetSpeed - currentSpeed) * 0.15;
            if (Math.abs(targetSpeed - currentSpeed) < 0.01) currentSpeed = targetSpeed;

            const formattedSpeed = currentSpeed < 10 ? currentSpeed.toFixed(2) : currentSpeed.toFixed(1);

            if (gaugeSpeedVal && gaugeReadout && gaugeReadout.classList.contains('active')) {
                gaugeSpeedVal.textContent = formattedSpeed;
            }

            // Real-time live data updates on telemetry cards
            if (activeTestType === 'download' && valDownload) {
                valDownload.textContent = formattedSpeed;
            } else if (activeTestType === 'upload' && valUpload) {
                valUpload.textContent = formattedSpeed;
            }

            drawGauge(currentSpeed);
            drawGraph();

            requestAnimationFrame(render);
        }
        requestAnimationFrame(render);
    }

    /**
     * Draw Speedometer Gauge Canvas
     */
    function drawGauge(speed) {
        if (!gaugeCtx) return;
        const ctx = gaugeCtx;
        const w = 380;
        const h = 380;
        const cx = w / 2;
        const cy = h / 2;
        const radius = 150;

        ctx.clearRect(0, 0, w, h);

        const startAngle = 0.75 * Math.PI;
        const endAngle = 2.25 * Math.PI;

        // Background Outer Dial Arc
        ctx.beginPath();
        ctx.arc(cx, cy, radius, startAngle, endAngle);
        ctx.lineWidth = 12;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.lineCap = 'round';
        ctx.stroke();

        // Convert speed (0 to 1000 Mbps adaptively) to dial angle
        const pct = speedToPct(speed);
        const currentAngle = startAngle + pct * (endAngle - startAngle);

        // Active Glowing Speed Arc
        if (pct > 0.001) {
            ctx.beginPath();
            ctx.arc(cx, cy, radius, startAngle, currentAngle);
            ctx.lineWidth = 14;
            
            const gradient = ctx.createLinearGradient(0, 0, w, h);
            if (activeTestType === 'upload') {
                gradient.addColorStop(0, '#b5179e');
                gradient.addColorStop(1, '#ff007f');
            } else {
                gradient.addColorStop(0, '#0066ff');
                gradient.addColorStop(1, '#00f2ff');
            }

            ctx.strokeStyle = gradient;
            ctx.lineCap = 'round';
            ctx.shadowColor = activeTestType === 'upload' ? 'rgba(255, 0, 127, 0.6)' : 'rgba(0, 242, 255, 0.6)';
            ctx.shadowBlur = 15;
            ctx.stroke();
            ctx.shadowBlur = 0; // reset
        }

        // Ticks & Numbers
        const ticks = [0, 1, 5, 10, 50, 100, 250, 500, 1000];
        ticks.forEach(tVal => {
            const tPct = speedToPct(tVal);
            const angle = startAngle + tPct * (endAngle - startAngle);
            const innerR = radius - 16;
            const outerR = radius - 6;

            const x1 = cx + innerR * Math.cos(angle);
            const y1 = cy + innerR * Math.sin(angle);
            const x2 = cx + outerR * Math.cos(angle);
            const y2 = cy + outerR * Math.sin(angle);

            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.lineWidth = tVal % 100 === 0 || tVal === 0 ? 3 : 1.5;
            ctx.strokeStyle = tPct <= pct ? '#00f2ff' : 'rgba(255, 255, 255, 0.3)';
            ctx.stroke();

            // Tick Text Label
            const textR = radius - 30;
            const tx = cx + textR * Math.cos(angle);
            const ty = cy + textR * Math.sin(angle) + 4;

            ctx.font = '600 11px Outfit, sans-serif';
            ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
            ctx.textAlign = 'center';
            ctx.fillText(tVal.toString(), tx, ty);
        });

        // Needle
        const needleAngle = currentAngle;
        const needleLen = radius - 25;
        const nx = cx + needleLen * Math.cos(needleAngle);
        const ny = cy + needleLen * Math.sin(needleAngle);

        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(nx, ny);
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#ffffff';
        ctx.shadowColor = 'rgba(0, 242, 255, 0.9)';
        ctx.shadowBlur = 10;
        ctx.stroke();
        ctx.shadowBlur = 0;

        // Needle Center Cap
        ctx.beginPath();
        ctx.arc(cx, cy, 7, 0, 2 * Math.PI);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
    }

    /**
     * Non-linear Speed to Percent scale converter
     */
    function speedToPct(val) {
        if (val <= 0) return 0;
        if (val >= 1000) return 1;

        // Piecewise log-scale interpolation
        if (val <= 10) return (val / 10) * 0.3; // 0 - 10 Mbps taking 30% of dial
        if (val <= 100) return 0.3 + ((val - 10) / 90) * 0.35; // 10 - 100 Mbps taking 35% of dial
        return 0.65 + ((val - 100) / 900) * 0.35; // 100 - 1000 Mbps taking 35% of dial
    }

    /**
     * Draw Realtime Sparkline Graph
     */
    function drawGraph() {
        if (!graphCtx || !graphCanvas) return;
        const ctx = graphCtx;
        const rect = graphCanvas.getBoundingClientRect();
        const w = rect.width || 800;
        const h = rect.height || 100;

        ctx.clearRect(0, 0, w, h);
        if (graphData.length < 2) return;

        const maxVal = Math.max(...graphData, 10);
        const stepX = w / Math.max(graphData.length - 1, 50);

        ctx.beginPath();
        ctx.moveTo(0, h);

        graphData.forEach((val, idx) => {
            const x = idx * stepX;
            const y = h - (val / maxVal) * (h - 15) - 5;
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });

        const isUpload = activeTestType === 'upload';
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = isUpload ? '#ff007f' : '#00f2ff';
        ctx.stroke();

        // Area Fill Gradient
        ctx.lineTo((graphData.length - 1) * stepX, h);
        ctx.lineTo(0, h);
        ctx.closePath();

        const areaGrad = ctx.createLinearGradient(0, 0, 0, h);
        if (isUpload) {
            areaGrad.addColorStop(0, 'rgba(255, 0, 127, 0.25)');
            areaGrad.addColorStop(1, 'rgba(255, 0, 127, 0)');
        } else {
            areaGrad.addColorStop(0, 'rgba(0, 242, 255, 0.25)');
            areaGrad.addColorStop(1, 'rgba(0, 242, 255, 0)');
        }
        ctx.fillStyle = areaGrad;
        ctx.fill();
    }
})();
