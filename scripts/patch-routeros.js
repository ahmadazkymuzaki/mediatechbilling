const fs = require('fs');
const path = require('path');

const targetFile = path.join(__dirname, '../node_modules/node-routeros/dist/Channel.js');

try {
    if (fs.existsSync(targetFile)) {
        let content = fs.readFileSync(targetFile, 'utf8');
        if (content.includes("case '!re':") && !content.includes("case '!empty':")) {
            content = content.replace("case '!re':", "case '!empty':\n            case '!re':");
            fs.writeFileSync(targetFile, content, 'utf8');
            console.log('✅ Successfully patched node-routeros Channel.js to support RouterOS v7.18+ !empty reply.');
        } else if (content.includes("case '!empty':")) {
            console.log('ℹ️ node-routeros is already patched for !empty reply.');
        } else {
            console.warn('⚠️ Could not find case "\'!re\'" in node-routeros Channel.js.');
        }
    } else {
        console.warn('⚠️ node-routeros Channel.js not found at ' + targetFile + '. Skip patching.');
    }
} catch (error) {
    console.error('❌ Error patching node-routeros:', error.message);
}
