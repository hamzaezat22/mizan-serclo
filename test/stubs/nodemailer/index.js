'use strict';
// بديل nodemailer للاختبار: لا يرسل شيئاً.
module.exports = { createTransport: () => ({ sendMail: async () => ({ accepted: [] }), verify: async () => true }) };
