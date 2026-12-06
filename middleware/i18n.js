const fs = require('fs');
const path = require('path');

let locales = {};
const localesPath = path.join(__dirname, '../locales');

// Load locales on startup
try {
    const id = JSON.parse(fs.readFileSync(path.join(localesPath, 'id.json'), 'utf8'));
    const en = JSON.parse(fs.readFileSync(path.join(localesPath, 'en.json'), 'utf8'));
    locales = { id, en };
} catch (err) {
    console.error('Error loading locales:', err);
}

module.exports = (req, res, next) => {
    // Determine language: query -> session -> default
    if (req.query.lang && ['id', 'en'].includes(req.query.lang)) {
        req.session.lang = req.query.lang;
    }
    
    const lang = req.session.lang || 'id';
    res.locals.currentLang = lang;

    // Helper to get nested values (e.g. "sidebar.dashboard")
    res.locals.__ = (key, data = {}) => {
        let translation = key.split('.').reduce((obj, i) => (obj ? obj[i] : null), locales[lang]);
        
        if (!translation) {
            // Fallback to ID if key missing in EN
            translation = key.split('.').reduce((obj, i) => (obj ? obj[i] : null), locales['id']) || key;
        }

        // Replace placeholders {{param}}
        if (typeof translation === 'string') {
            Object.keys(data).forEach(k => {
                translation = translation.replace(`{{${k}}}`, data[k]);
            });
        }
        
        return translation;
    };

    next();
};
