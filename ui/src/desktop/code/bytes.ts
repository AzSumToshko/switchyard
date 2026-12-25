// How large a text is as the daemon counts it: in UTF-8 bytes. The editor holds text as UTF-16
// characters, and a character outside plain ASCII takes two to four bytes, so a text can be under
// a limit in characters and over it in bytes.

/**
 * The number of bytes `text` takes in UTF-8. Counted without making the bytes: this runs a moment
 * after each edit, on texts of up to several megabytes.
 */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      // A pair of UTF-16 units is one character of four bytes.
      bytes += 4;
      index++;
    } else bytes += 3; // A lone half of a pair is written as the replacement character, three bytes.
  }
  return bytes;
}

/** Whether `text` is more than `limit` bytes in UTF-8. Most texts are decided by their length alone. */
export function overBytes(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false;
  return utf8Length(text) > limit;
}
