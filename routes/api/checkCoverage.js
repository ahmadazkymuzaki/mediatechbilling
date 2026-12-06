const express = require('express');
const router = express.Router();
const billingManager = require('../../config/billing');

// Rumus Haversine untuk menghitung jarak antara dua koordinat (dalam meter)
function getDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // Radius bumi dalam meter
    const φ1 = lat1 * Math.PI / 180;
    const φ2 = lat2 * Math.PI / 180;
    const Δφ = (lat2 - lat1) * Math.PI / 180;
    const Δλ = (lon2 - lon1) * Math.PI / 180;

    const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
              Math.cos(φ1) * Math.cos(φ2) *
              Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c; 
}

/**
 * POST /api/check-coverage
 * Input: user_lat, user_lng
 */
router.post('/check-coverage', async (req, res) => {
    try {
        const { user_lat, user_lng } = req.body;
        if (!user_lat || !user_lng) {
            return res.status(400).json({ success: false, message: "Koordinat tidak lengkap" });
        }

        // Ambil semua area jangkauan dari database
        const areas = await new Promise((resolve, reject) => {
            billingManager.db.all("SELECT * FROM coverage_areas WHERE latitude IS NOT NULL AND longitude IS NOT NULL", (err, rows) => {
                if (err) reject(err); else resolve(rows);
            });
        });

        let closestArea = null;
        let isCovered = false;

        for (const area of areas) {
            const distance = getDistance(user_lat, user_lng, area.latitude, area.longitude);
            if (distance <= area.radius_meters) {
                isCovered = true;
                closestArea = area;
                break; // Hentikan jika sudah menemukan satu yang masuk jangkauan
            }
        }

        if (isCovered) {
            res.json({
                success: true,
                status: 'covered',
                area: closestArea.name,
                message: `Lokasi Anda terjangkau oleh layanan di area ${closestArea.name}.`
            });
        } else {
            res.json({
                success: true,
                status: 'not_covered',
                message: "Maaf, lokasi Anda saat ini belum terjangkau layanan kami."
            });
        }
    } catch (error) {
        console.error('Error checking coverage:', error);
        res.status(500).json({ success: false, message: "Terjadi kesalahan server" });
    }
});

module.exports = router;
