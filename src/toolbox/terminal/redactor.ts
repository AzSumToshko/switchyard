// Keeps the secrets a caller's programs were given out of everything the caller is shown.
//
// Only the exact values are looked for. The rules reports use (src/reportkit.ts), which hide what
// merely looks like a secret, would also hide parts of the code and settings an agent reads in its
// terminal, and it would work on from a wrong text; they are used where text is kept or sent
// further (the app's list of terminals, the map).

export class Redactor {
  private values: string[] = [];

  get active(): boolean {
    return this.values.length > 0;
  }

  add(value: string): void {
    // A key of several lines is printed line by line. Under four characters hiding it would only
    // riddle the text with holes that give it away.
    for (const part of [value, value.trim(), ...value.split(/\r?\n/).filter((line) => line.length >= 8)]) {
      if (part.length >= 4 && !this.values.includes(part)) this.values.push(part);
    }
    this.values.sort((a, b) => b.length - a.length);
  }

  clean(text: string): string {
    for (const value of this.values) if (text.includes(value)) text = text.split(value).join("[redacted]");
    return text;
  }
}
