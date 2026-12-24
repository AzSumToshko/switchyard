// Settings, the assistant's section, "About her": her name, what she calls the user, the words she
// answers to, and how she talks, each way of talking shown by the same answer given in it.
import { useId } from "react";
import type { VoiceStyle } from "../../../../src/config";
import { Icon } from "../../components/icons";
import { DEFAULT_NAME, nameInBulgarian, nameTyped, renamed, STYLE_QUESTION, styles, wakeChange, wakeOffer, wakeSetting, wakeWords } from "../../lib/voice-panel";
import { Row, TagInput } from "./fields";
import { Ability, Group, useHer } from "./voice-parts";

function Styles() {
  const { v, change } = useHer();
  const group = useId();
  const chosen: VoiceStyle = v.style ?? "warm";
  return (
    <div className="her-styles" role="radiogroup" aria-label="How she talks">
      {styles(v.call_me).map((style) => (
        <label key={style.id} className={`her-card her-style${style.id === chosen ? " on" : ""}`}>
          <input type="radio" name={group} checked={style.id === chosen} onChange={() => change({ style: style.id })} aria-label={`${style.title}. ${style.text}`} aria-describedby={`${group}-${style.id}`} />
          <span className="her-card-head"><b>{style.title}</b><span className="her-mark" aria-hidden="true">{style.id === chosen ? <Icon name="check" size={12} /> : null}</span></span>
          <span className="her-card-text">{style.text}</span>
          <span className="her-quote" id={`${group}-${style.id}`}>{`“${style.example}”`}</span>
        </label>
      ))}
    </div>
  );
}

export function HerPart() {
  const { v, saved, name, change } = useHer();
  const words = wakeWords(v.wake_word);
  const offer = wakeOffer(words, name);
  const bulgarian = nameInBulgarian(name);
  const waking = wakeChange(saved.wake_word, v.wake_word);
  return (
    <>
      <Group title="Names" text="What she is called, and what she calls you.">
        <Row title="Her name" text="Used wherever she is shown and when she speaks of herself. Where she answers to her name, that word changes with it.">
          <input className="her-field" aria-label="Her name" spellCheck={false} autoComplete="off" maxLength={40} placeholder={DEFAULT_NAME} value={v.name ?? ""} onChange={(event) => change(renamed(v, event.target.value))} />
        </Row>
        <Row title="What she calls you" text="She uses it now and then, not in every sentence. Leave it empty and she uses no name.">
          <input className="her-field" aria-label="What she calls you" spellCheck={false} autoComplete="off" maxLength={40} placeholder="No name" value={v.call_me ?? ""} onChange={(event) => change({ call_me: nameTyped(event.target.value) })} />
        </Row>
        <div className="set-row her-wake">
          <div className="text">
            <h2>Words she answers to</h2>
            <p>{`Say one of them, then what you want.${bulgarian !== name && words.includes(name.toLowerCase()) ? ` She hears “${bulgarian}” as well.` : ""} Short, common words set her off by accident.`}</p>
            {waking ? <p className="her-waking" role="status">{waking}</p> : null}
            {offer ? <p className="her-offer"><button className="small" onClick={() => change({ wake_word: wakeSetting([...words, offer], name) })}><Icon name="plus" size={12} />{`Answer to “${offer}” too`}</button></p> : null}
          </div>
          <TagInput label="Add a word she answers to" placeholder={name.toLowerCase()} values={words} onChange={(next) => change({ wake_word: wakeSetting(next, name) })} />
        </div>
      </Group>
      <Group title="How she talks" text={`The same answer to “${STYLE_QUESTION}”, in each of the four. She keeps to it in Bulgarian and in English.`} plain>
        <Styles />
      </Group>
      <Group title="Once a day">
        <Ability name="greet" title="Greet me and say what is waiting" text="The first time you speak or write to her in a day, she begins with a greeting and one sentence on what waits for you. She never starts by herself." />
      </Group>
    </>
  );
}
