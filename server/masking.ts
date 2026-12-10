/**
 * Privacy-first PII masking helper.
 * Mask phone numbers, Moroccan CINs, emails, and bank cards in outputs.
 */

export function maskPII(text: string): string {
  if (!text) return text;

  let masked = text;

  // Replace complete Moroccan mobile and landline numbers.
  masked = masked.replace(/(?<!\d)(?:(?:\+|00)212[\s.-]?[5-7](?:[\s.-]?\d){8}|0[5-7](?:[\s.-]?\d){7,8})(?!\d)/g, String.fromCharCode(0x2022).repeat(10));

  // Mask email addresses
  masked = masked.replace(/([a-zA-Z0-9_.+-])[a-zA-Z0-9_.+-]*@([a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+)/g, (match, firstLetter, domain) => {
    return `${firstLetter}***@${domain}`;
  });

  // Mask Moroccan CIN (e.g., AB123456, BK987654)
  masked = masked.replace(/\b([A-Z]{1,2})(\d{2})\d{2,4}(\d{2})\b/g, '$1$2****$3');

  // Mask Credit Cards / RIB (16 to 24 digits with spaces/hyphens)
  masked = masked.replace(/\b(\d{4})[\s-]?(?:\d{4}[\s-]?){2,4}(\d{4})\b/g, '$1 **** **** $2');

  return masked;
}
