// Names and values as rows that can be added to: build arguments, a volume's options.
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";

export interface Pair { name: string; value: string }
/** The rows that were filled in. */
export const filled = (rows: Pair[]): Pair[] => rows.map((row) => ({ name: row.name.trim(), value: row.value })).filter((row) => row.name);

export function Pairs({ label, rows, onChange, example, add, help }: { label: string; rows: Pair[]; onChange: (rows: Pair[]) => void; example: [name: string, value: string]; add: string; help?: string }) {
  const put = (index: number, change: Partial<Pair>) => onChange(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
  return (
    <div className="field dk-pairs" role="group" aria-label={label}>
      <span className="label">{label}</span>
      {rows.map((row, index) => (
        <span className="row" key={index}>
          <input type="text" value={row.name} placeholder={example[0]} aria-label={`Name ${index + 1}`} spellCheck={false} autoFocus={index === rows.length - 1 && !row.name && index > 0} onChange={(event) => put(index, { name: event.target.value })} />
          <input type="text" value={row.value} placeholder={example[1]} aria-label={`Value ${index + 1}`} spellCheck={false} onChange={(event) => put(index, { value: event.target.value })} />
          <IconButton icon="x" label="Take this row away" type="button" className="quiet" onClick={() => onChange(rows.filter((_, at) => at !== index))} />
        </span>
      ))}
      <button type="button" className="quiet small add" onClick={() => onChange([...rows, { name: "", value: "" }])}><Icon name="plus" size={14} />{add}</button>
      {help ? <span className="help">{help}</span> : null}
    </div>
  );
}
