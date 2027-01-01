// A date shown as Google Calendar shows it ("Fri, Nov 13, 2026") that can be typed ("3/1/2019",
// "Mar 1 2019", "2019": see dateText.ts) or picked from a month grid. Its value is a `YYYY-MM-DD`
// string ("" for none, with a placeholder). Focus stays on the field. Typing moves the grid to the
// date read so far; Enter or leaving the field takes it, and Escape puts the text back. Otherwise
// arrows move a day or a week, PageUp/PageDown a month (with Shift a year), Home/End to the week's
// ends, Enter or Space picks, Escape closes only the grid. While typing, Left/Right/Home/End/Space
// edit the text, and Up/Down/PageUp/PageDown leave it for the grid.
import { ChevronLeft, ChevronRight, CalendarDays } from "lucide-react";
import {
  forwardRef,
  type InputHTMLAttributes,
  type KeyboardEvent,
  useCallback,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { cx } from "../../lib/utils";
import { parseDateText, SHOWN_DATE } from "./dateText";
import { IconButton } from "./IconButton";
import { PickerPopover } from "./Picker";

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const utcOf = (date: string) =>
  Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
const fromUtc = (ms: number) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
export const isDateValue = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
const addDays = (date: string, n: number) => fromUtc(utcOf(date) + n * DAY_MS);
const weekdayOf = (date: string) => new Date(utcOf(date)).getUTCDay();
/** `date` moved by `n` months, kept within the month (Jan 31 + 1 month is Feb 28). */
function addMonths(date: string, n: number): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)) - 1 + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return fromUtc(Date.UTC(y, m, Math.min(Number(date.slice(8, 10)), last)));
}
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const format = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).format(new Date(utcOf(date)));

/** "Fri, Nov 13, 2026". */
export const formatDateValue = (date: string) => format(date, SHOWN_DATE);

const clamp = (date: string, min?: string, max?: string) =>
  min && date < min ? min : max && date > max ? max : date;

export interface DateFieldProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "children" | "type" | "min" | "max" | "placeholder"
> {
  /** `YYYY-MM-DD`, or "" for no date. */
  value: string;
  onChange(date: string): void;
  /** Enter or the grid chose the date it already has (`onChange` only hears about a new one). */
  onRepick?(): void;
  /** Days before `min` or after `max` can't be picked, and typing one is turned down. */
  min?: string;
  max?: string;
  /** The grid's first weekday: 0 Sunday, 1 Monday, 6 Saturday. */
  weekStart?: number;
  /** Shown when there's no date. With one, emptying the field chooses no date. */
  placeholder?: string;
  /** Opens with the grid showing (a "Go to date" dialog). */
  defaultOpen?: boolean;
  /** Keep the grid within its dialog for assistive technology. */
  inlinePopover?: boolean;
  /**
   * Leaving the field takes a typed date (default). False puts the value back instead, where a
   * date acts at once (Plan today) and only Enter or the grid should choose one.
   */
  commitOnBlur?: boolean;
}

export const DateField = forwardRef<HTMLInputElement, DateFieldProps>(function DateField(
  {
    value,
    onChange,
    onRepick,
    min,
    max,
    weekStart = 0,
    placeholder = "",
    defaultOpen = false,
    inlinePopover,
    commitOnBlur = true,
    className,
    disabled,
    onKeyDown: onKeyDownProp,
    onFocus: onFocusProp,
    onBlur: onBlurProp,
    ...rest
  },
  forwarded,
) {
  const id = useId();
  const gridId = `${id}-grid`;
  const titleId = `${id}-title`;
  const dayId = (date: string) => `${id}-d${date}`;
  const frame = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(forwarded, () => input.current!, []);
  const has = isDateValue(value);
  const shown = has ? formatDateValue(value) : "";
  const start = () => clamp(has ? value : today(), min, max);
  const [open, setOpen] = useState(defaultOpen);
  const [cursor, setCursor] = useState(start);
  /** What's being typed; null shows the value. */
  const [text, setTextState] = useState<string | null>(null);
  // Also kept here, read by `commit`: Enter's change can blur the field (Plan today moves focus on)
  // before the next render, and that blur mustn't take the same text a second time.
  const draft = useRef<string | null>(null);
  const setText = (next: string | null) => {
    draft.current = next;
    setTextState(next);
  };

  const show = () => {
    setCursor(start());
    setOpen(true);
  };
  const close = useCallback(() => setOpen(false), []);
  const allowed = (date: string) => !(min && date < min) && !(max && date > max);
  const set = (date: string, chosen: boolean) => {
    setText(null);
    if (date !== value) onChange(date);
    else if (chosen) onRepick?.();
  };
  const pick = (date: string) => {
    if (!allowed(date)) return;
    setOpen(false);
    set(date, true);
  };
  const move = (date: string) => setCursor(clamp(date, min, max));
  /** Puts the value back in the field and the grid. */
  const revert = () => {
    setText(null);
    setCursor(start());
  };
  /** Takes what was typed if it's a date it can have ("" for none); false when it isn't. */
  const commit = (chosen: boolean) => {
    const typed = draft.current;
    if (typed === null) return true;
    const date = typed.trim() === "" ? (placeholder ? "" : null) : parseDateText(typed);
    if (date === null || (date !== "" && !allowed(date))) return false;
    set(date, chosen);
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    onKeyDownProp?.(e);
    if (e.defaultPrevented || disabled) return;
    const typing = text !== null;
    switch (e.key) {
      case "Enter":
        if (typing) {
          if (commit(true)) close();
          // Emptied, where a date is needed: the date comes back. Anything else stays to be fixed.
          else if (text.trim() === "") revert();
        } else if (open) pick(cursor);
        else show();
        break;
      case " ":
        if (typing) return;
        if (open) pick(cursor);
        else show();
        break;
      case "Escape":
        if (typing) revert();
        else if (open) close();
        else return;
        break;
      case "Tab":
        close();
        return;
      case "ArrowUp":
      case "ArrowDown":
      case "PageUp":
      case "PageDown": {
        const page = e.key.startsWith("Page");
        if (!open) {
          if (page) return;
          setText(null);
          show();
          break;
        }
        setText(null);
        const by = e.shiftKey ? 12 : 1;
        if (e.key === "ArrowUp") move(addDays(cursor, -7));
        else if (e.key === "ArrowDown") move(addDays(cursor, 7));
        else move(addMonths(cursor, e.key === "PageUp" ? -by : by));
        break;
      }
      case "ArrowLeft":
      case "ArrowRight":
      case "Home":
      case "End": {
        // The text's own keys while typing, or with no grid to move in.
        if (typing || !open) return;
        const offset = (weekdayOf(cursor) - weekStart + 7) % 7;
        if (e.key === "ArrowLeft") move(addDays(cursor, -1));
        else if (e.key === "ArrowRight") move(addDays(cursor, 1));
        else if (e.key === "Home") move(addDays(cursor, -offset));
        else move(addDays(cursor, 6 - offset));
        break;
      }
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  // Six weeks always, so the grid never changes height between months.
  const monthStart = `${cursor.slice(0, 7)}-01`;
  const first = addDays(monthStart, -((weekdayOf(monthStart) - weekStart + 7) % 7));
  const days = Array.from({ length: 42 }, (_, i) => addDays(first, i));
  const now = today();

  return (
    <>
      <span
        ref={frame}
        className={cx("ui-field ui-date-field", disabled && "ui-field--disabled", className)}
        onMouseDown={(e) => {
          if (e.button !== 0 || disabled) return;
          // The first press (or one on the frame or icon) focuses the field with its text all
          // selected, so typing replaces the date; once focused, a press in the text places the caret.
          if (e.target !== input.current || document.activeElement !== input.current) {
            e.preventDefault();
            input.current?.focus();
          }
        }}
        onClick={() => {
          if (disabled) return;
          if (text !== null) setOpen(true);
          else if (open) close();
          else show();
        }}
      >
        <span className="ui-date-field__text">
          {/* Sizes the field by the date (or placeholder), as before it could be typed in. */}
          <span className="ui-date-field__sizer" aria-hidden="true">
            {shown || placeholder}
          </span>
          <input
            {...rest}
            ref={input}
            type="text"
            role="combobox"
            aria-haspopup="grid"
            aria-expanded={open}
            aria-controls={open ? gridId : undefined}
            aria-activedescendant={open ? dayId(cursor) : undefined}
            className="ui-date-field__input"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            placeholder={placeholder || undefined}
            value={text ?? shown}
            onFocus={(e) => {
              onFocusProp?.(e);
              e.currentTarget.select();
            }}
            onChange={(e) => {
              const next = e.currentTarget.value;
              setText(next);
              const typed = parseDateText(next);
              if (typed && allowed(typed)) {
                setCursor(typed);
                setOpen(true);
              }
            }}
            onKeyDown={onKeyDown}
            onBlur={(e) => {
              onBlurProp?.(e);
              if (!commitOnBlur || !commit(false)) setText(null);
              close();
            }}
          />
        </span>
        <span className="ui-field__icon" aria-hidden="true">
          <CalendarDays />
        </span>
      </span>
      {open && (
        <PickerPopover anchor={frame} onClose={close} inline={inlinePopover}>
          <div className="ui-calendar">
            <div className="ui-calendar__head">
              <span id={titleId} className="ui-calendar__title" aria-live="polite">
                {format(cursor, { month: "long", year: "numeric" })}
              </span>
              <IconButton
                size="sm"
                tabIndex={-1}
                label="Previous month"
                icon={<ChevronLeft />}
                onClick={() => move(addMonths(cursor, -1))}
              />
              <IconButton
                size="sm"
                tabIndex={-1}
                label="Next month"
                icon={<ChevronRight />}
                onClick={() => move(addMonths(cursor, 1))}
              />
            </div>
            <div id={gridId} role="grid" aria-labelledby={titleId} className="ui-calendar__grid">
              <div role="row" className="ui-calendar__row">
                {days.slice(0, 7).map((d) => (
                  <span
                    key={d}
                    role="columnheader"
                    aria-label={format(d, { weekday: "long" })}
                    className="ui-calendar__weekday"
                  >
                    {format(d, { weekday: "narrow" })}
                  </span>
                ))}
              </div>
              {[0, 1, 2, 3, 4, 5].map((w) => (
                <div key={w} role="row" className="ui-calendar__row">
                  {days.slice(w * 7, w * 7 + 7).map((d) => (
                    <div
                      key={d}
                      id={dayId(d)}
                      role="gridcell"
                      aria-label={format(d, {
                        weekday: "long",
                        month: "long",
                        day: "numeric",
                        year: "numeric",
                      })}
                      aria-selected={d === value}
                      aria-disabled={!allowed(d) || undefined}
                      aria-current={d === now ? "date" : undefined}
                      data-active={d === cursor || undefined}
                      className={cx(
                        "ui-calendar__day",
                        d.slice(0, 7) !== cursor.slice(0, 7) && "ui-calendar__day--outside",
                        d === now && "ui-calendar__day--today",
                      )}
                      onClick={() => pick(d)}
                    >
                      {Number(d.slice(8))}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </PickerPopover>
      )}
    </>
  );
});
