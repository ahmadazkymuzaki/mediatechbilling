/**
 * International Phone Number Utility (E.164 + WhatsApp Baileys + Legacy ID Compatibility)
 * Powered by Google libphonenumber metadata via libphonenumber-js.
 *
 * Rules:
 * - Default country: Indonesia ('ID' / +62)
 * - Database storage format: Strict E.164 (e.g. '+6281234567890', '+60123456789', '+14155552671')
 * - WhatsApp / Baileys JID format: Digits without '+' (e.g. '6281234567890@s.whatsapp.net')
 * - Backward compatible with legacy Indonesian numbers ('0812...', '812...', '62812...', '0 818...')
 */

const {
    parsePhoneNumberFromString,
    getCountryCallingCode,
    getCountries
} = require('libphonenumber-js/max');

const DEFAULT_COUNTRY = 'ID';
const SUPPORTED_COUNTRIES = new Set(getCountries());

function sanitizeCountryIso(country) {
    if (!country || typeof country !== 'string') return DEFAULT_COUNTRY;
    const upper = country.trim().toUpperCase();
    return SUPPORTED_COUNTRIES.has(upper) ? upper : DEFAULT_COUNTRY;
}

/**
 * Strip WhatsApp domain suffix (@s.whatsapp.net / @c.us) if present.
 */
function stripWhatsAppDomain(raw) {
    return String(raw || '')
        .trim()
        .replace(/@(s\.whatsapp\.net|c\.us)$/i, '')
        .replace(/:\d+$/, ''); // strip Baileys device suffix like 62812xxx:12
}

/**
 * Parse and validate a phone number from any country (defaults to Indonesia +62).
 *
 * @param {string|number} input - Raw phone input (e.g. '081234567890', '81234567890', '+60123456789', '(415) 555-2671')
 * @param {string} [defaultCountry='ID'] - ISO 3166-1 alpha-2 country code (e.g. 'ID', 'MY', 'SG', 'US', 'SA', 'JP')
 * @returns {{
 *   valid: boolean,
 *   possible: boolean,
 *   e164: string,
 *   digits: string,
 *   country: string,
 *   callingCode: string,
 *   nationalNumber: string,
 *   formatInternational: string,
 *   error: string|null
 * }}
 */
function parsePhone(input, defaultCountry = DEFAULT_COUNTRY) {
    const emptyResult = {
        valid: false,
        possible: false,
        e164: '',
        digits: '',
        country: '',
        callingCode: '',
        nationalNumber: '',
        formatInternational: '',
        error: 'Nomor telepon wajib diisi.'
    };

    if (input === null || input === undefined) return emptyResult;
    let raw = stripWhatsAppDomain(input);
    if (!raw) return emptyResult;

    const region = sanitizeCountryIso(defaultCountry);

    // Keep only digits and a single leading '+'
    const hasExplicitPlus = raw.trim().startsWith('+');
    const hasDoubleZero = !hasExplicitPlus && raw.replace(/[\s().-]/g, '').startsWith('00');
    const digitsOnly = raw.replace(/\D/g, '');

    if (!digitsOnly) {
        return { ...emptyResult, error: 'Nomor telepon harus berisi angka yang valid.' };
    }

    let candidateStr = '';
    let parsed = null;

    if (hasExplicitPlus) {
        candidateStr = '+' + digitsOnly;
        parsed = parsePhoneNumberFromString(candidateStr);
    } else if (hasDoubleZero && digitsOnly.length > 4) {
        candidateStr = '+' + digitsOnly.slice(2);
        parsed = parsePhoneNumberFromString(candidateStr);
    } else if (region !== 'ID') {
        // Explicit foreign country selected by user/admin (e.g. MY, SG, US)
        parsed = parsePhoneNumberFromString(digitsOnly, region);
        // If user already typed the country calling code without '+' (e.g. '60123456789' with MY)
        if ((!parsed || !parsed.isValid()) && digitsOnly.length >= 8) {
            const withPlus = parsePhoneNumberFromString('+' + digitsOnly);
            if (withPlus && withPlus.isValid()) {
                parsed = withPlus;
            }
        }
    } else {
        // Default country is Indonesia ('ID' / +62)
        if (digitsOnly.startsWith('0')) {
            // Standard local Indonesian format: 081234567890 or 0215551234
            parsed = parsePhoneNumberFromString(digitsOnly, 'ID');
        } else if (digitsOnly.startsWith('62') && digitsOnly.length >= 10) {
            // Indonesian with 62 prefix without '+': 6281234567890
            parsed = parsePhoneNumberFromString('+' + digitsOnly);
        } else if (/^8\d{7,12}$/.test(digitsOnly)) {
            // Indonesian mobile without leading 0: 81234567890 -> +6281234567890
            parsed = parsePhoneNumberFromString('+62' + digitsOnly);
        } else {
            // Non-0 / non-ID-mobile digits (e.g. '60123456789', '6591234567', '14155552671' from WhatsApp JID or direct input)
            const asIntl = parsePhoneNumberFromString('+' + digitsOnly);
            if (asIntl && asIntl.isValid()) {
                parsed = asIntl;
            } else {
                parsed = parsePhoneNumberFromString(digitsOnly, 'ID');
            }
        }
    }

    if (parsed) {
        const isValid = parsed.isValid();
        // Tolerate legacy 13-14 digit Indonesian mobile numbers if libphonenumber marks isPossible()
        const isLegacyIdMobile =
            parsed.country === 'ID' &&
            /^8\d{7,13}$/.test(String(parsed.nationalNumber || '')) &&
            parsed.isPossible();

        if (isValid || isLegacyIdMobile) {
            const e164 = parsed.number; // Always '+<callingCode><nationalNumber>' with zero spaces
            const country = parsed.country || region;
            const callingCode = String(parsed.countryCallingCode || '');
            return {
                valid: true,
                possible: true,
                e164,
                digits: e164.slice(1),
                country,
                callingCode: callingCode ? `+${callingCode}` : '',
                nationalNumber: String(parsed.nationalNumber || ''),
                formatInternational: parsed.formatInternational ? parsed.formatInternational() : e164,
                error: null
            };
        }

        // Build clear error reason
        const possible = parsed.isPossible();
        let errReason = `Format nomor telepon tidak valid untuk negara ${parsed.country || region}.`;
        if (!possible) {
            if (digitsOnly.length < 7) {
                errReason = 'Nomor telepon terlalu pendek.';
            } else if (digitsOnly.length > 15) {
                errReason = 'Nomor telepon terlalu panjang (maksimal 15 digit standar E.164).';
            }
        }
        return {
            valid: false,
            possible,
            e164: '',
            digits: '',
            country: parsed.country || region,
            callingCode: parsed.countryCallingCode ? `+${parsed.countryCallingCode}` : '',
            nationalNumber: String(parsed.nationalNumber || ''),
            formatInternational: '',
            error: errReason
        };
    }

    return {
        ...emptyResult,
        country: region,
        error: digitsOnly.length < 7
            ? 'Nomor telepon terlalu pendek.'
            : 'Format nomor telepon tidak dikenali. Periksa pilihan negara dan nomor Anda.'
    };
}

/**
 * Convert input phone number to strict E.164 format (e.g. '+6281234567890', '+60123456789').
 * Returns '' if invalid or empty.
 */
function toE164(input, defaultCountry = DEFAULT_COUNTRY) {
    const res = parsePhone(input, defaultCountry);
    if (res.valid) return res.e164;

    // Fallback for legacy unvalidated calls only if non-empty 8-15 digits
    const raw = stripWhatsAppDomain(input);
    const hasPlus = raw.startsWith('+');
    const digits = raw.replace(/\D/g, '');
    if (!digits || digits.length < 8 || digits.length > 15) return '';
    if (hasPlus) return '+' + digits;
    if ( sanitizeCountryIso(defaultCountry) === 'ID') {
        if (digits.startsWith('0')) return '+62' + digits.slice(1);
        if (digits.startsWith('62')) return '+' + digits;
        if (/^8\d{7,13}$/.test(digits)) return '+62' + digits;
    } else {
        try {
            const cc = getCountryCallingCode(sanitizeCountryIso(defaultCountry));
            const nat = digits.startsWith('0') ? digits.slice(1) : digits;
            return `+${cc}${nat}`;
        } catch (_) {}
    }
    return '+' + digits;
}

/**
 * Validate phone number strictly for API / Form controllers.
 */
function validatePhone(input, defaultCountry = DEFAULT_COUNTRY) {
    const parsed = parsePhone(input, defaultCountry);
    return {
        valid: parsed.valid,
        e164: parsed.e164,
        digits: parsed.digits,
        country: parsed.country || sanitizeCountryIso(defaultCountry),
        callingCode: parsed.callingCode,
        nationalNumber: parsed.nationalNumber,
        message: parsed.error || 'Valid'
    };
}

/**
 * Normalize phone number to clean international digits WITHOUT '+' (e.g. '6281234567890', '60123456789', '14155552671').
 * Used across WhatsApp Baileys JID builders, Wablas, Meta Cloud API, and internal comparisons.
 * NEVER prepends '62' to numbers that already carry another valid country code!
 */
function normalizePhone(input, defaultCountry = DEFAULT_COUNTRY) {
    if (input === null || input === undefined) return '';
    const rawStr = String(input).trim();
    if (!rawStr) return '';

    // Preserve group/broadcast identifiers untouched if accidentally passed
    if (/@(g\.us|lid|broadcast)$/i.test(rawStr)) return rawStr;

    const parsed = parsePhone(rawStr, defaultCountry);
    if (parsed.valid && parsed.digits) {
        return parsed.digits;
    }

    // Legacy safe fallback if input is non-standard (e.g. system placeholder '0000000000' or partial search)
    let s = stripWhatsAppDomain(rawStr).replace(/[^0-9+]/g, '');
    if (!s) return '';
    if (s.startsWith('+')) {
        return s.slice(1).replace(/\D/g, '');
    }
    const digits = s.replace(/\D/g, '');
    if (sanitizeCountryIso(defaultCountry) === 'ID') {
        if (digits.startsWith('0') && !/^0+$/.test(digits)) return '62' + digits.slice(1);
        if (digits.startsWith('62')) return digits;
        if (/^8[0-9]{7,13}$/.test(digits)) return '62' + digits;
    }
    return digits;
}

/**
 * Convert phone number or existing JID to a valid Baileys WhatsApp JID.
 * Returns null if the phone number is invalid so invalid numbers never enter the send queue!
 */
function toWhatsAppJid(input, defaultCountry = DEFAULT_COUNTRY) {
    if (!input) return null;
    const raw = String(input).trim();
    if (!raw) return null;

    // Group or LID JIDs pass through directly
    if (raw.endsWith('@g.us') || raw.endsWith('@lid') || raw.endsWith('@broadcast')) {
        return raw;
    }

    const parsed = parsePhone(raw, defaultCountry);
    if (!parsed.valid || !parsed.digits) {
        return null;
    }
    return `${parsed.digits}@s.whatsapp.net`;
}

/**
 * Generate a safe https://wa.me/<digits> URL for both Indonesian and international numbers.
 */
function toWaMeUrl(input, defaultCountry = DEFAULT_COUNTRY) {
    const digits = normalizePhone(input, defaultCountry).replace(/\D/g, '');
    return digits ? `https://wa.me/${digits}` : '#';
}

/**
 * Generate all equivalent lookup variants for SQLite WHERE phone IN (...) queries.
 * Ensures 100% compatibility between:
 * - Legacy Indonesian numbers ('081234567890', '81234567890', '6281234567890', '0 818...')
 * - New E.164 Indonesian numbers ('+6281234567890')
 * - International E.164 & WhatsApp JID numbers ('+60123456789', '60123456789', '0123456789', '+6591234567', '+14155552671', '+819012345678')
 */
function generatePhoneVariants(input, defaultCountry = DEFAULT_COUNTRY) {
    const raw = stripWhatsAppDomain(input);
    if (!raw) return [];

    const variants = new Set([raw]);
    const compact = raw.replace(/\s+/g, '');
    if (compact) variants.add(compact);

    const digitsOnly = raw.replace(/\D/g, '');
    if (digitsOnly) {
        variants.add(digitsOnly);
        variants.add('+' + digitsOnly);
    }

    const parsed = parsePhone(raw, defaultCountry);
    if (parsed.valid) {
        variants.add(parsed.e164);                 // '+6281234567890' or '+60123456789'
        variants.add(parsed.digits);               // '6281234567890' or '60123456789'
        if (parsed.nationalNumber) {
            variants.add(parsed.nationalNumber);   // '81234567890' or '123456789'
            variants.add('0' + parsed.nationalNumber); // '081234567890' or '0123456789'
        }
    } else {
        const norm = normalizePhone(raw, defaultCountry);
        if (norm) {
            variants.add(norm);
            variants.add('+' + norm);
            if (norm.startsWith('62')) {
                const nat = norm.slice(2);
                variants.add('0' + nat);
                variants.add(nat);
            }
        }
    }

    // Special case: if raw digits could ALSO be an international E.164 without '+' (e.g. Japan '819012345678' from Baileys JID)
    if (!raw.startsWith('+') && digitsOnly.length >= 9) {
        const intlParsed = parsePhoneNumberFromString('+' + digitsOnly);
        if (intlParsed && intlParsed.isValid()) {
            variants.add(intlParsed.number);
            variants.add(intlParsed.number.slice(1));
        }
    }

    return Array.from(variants).filter(Boolean);
}

module.exports = {
    DEFAULT_COUNTRY,
    parsePhone,
    toE164,
    validatePhone,
    normalizePhone,
    toWhatsAppJid,
    toWaMeUrl,
    generatePhoneVariants,
    sanitizeCountryIso
};
