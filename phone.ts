// Free phone-number login. Firebase Email/Password auth is used underneath: each phone
// number maps to a private, never-emailed address like 254712345678@phone.pakakumi.app.
// No SMS is sent, so there is no per-SMS cost. (Trade-off: no OTP, so no phone ownership check.)
export function normalizeKenyanPhone(input: string): string | null {
  let d = input.replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('254')) d = d.slice(3);
  else if (d.startsWith('0')) d = d.slice(1);
  return /^[17]\d{8}$/.test(d) ? '254' + d : null;
}
export const phoneToEmail = (phone254: string) => `${phone254}@phone.pakakumi.app`;
