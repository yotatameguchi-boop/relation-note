import { fieldName, type AnswerValues, type Question } from "@/lib/publicForm";

/** 公開フォームの入力欄（公開画面と、作成画面のプレビューで共通） */
export function PublicFormFields({ questions, values, errors, disabled = false }: {
  questions: Question[]; values?: AnswerValues; errors?: Record<string, string>; disabled?: boolean;
}) {
  return (
    <>
      {questions.map((q) => {
        const name = fieldName(q);
        const inputId = `pf-${q.id}`;
        const err = errors?.[q.id];
        const describedBy = [q.help ? `${inputId}-help` : "", err ? `${inputId}-err` : ""].filter(Boolean).join(" ") || undefined;
        const v = values?.[q.id];
        const text = typeof v === "string" ? v : "";
        const common = { id: inputId, name, disabled, "aria-invalid": err ? true : undefined, "aria-describedby": describedBy, required: q.required && !disabled };
        const head = (
          <>
            {q.label}{q.required ? <span className="pf-required">必須</span> : null}
          </>
        );
        const notes = (
          <>
            {q.help && <div id={`${inputId}-help`} className="small muted pf-help">{q.help}</div>}
            {err && <div id={`${inputId}-err`} className="pf-error" role="alert">{err}</div>}
          </>
        );
        if (q.type === "multi_select") {
          const picked = Array.isArray(v) ? v : [];
          return (
            <fieldset key={`${q.id}-${picked.join("|")}`} className="pf-field pf-group" aria-describedby={describedBy}>
              <legend className="pf-label">{head}</legend>
              <div className="pf-choices">
                {q.options.map((o) => (
                  <label key={o} className="pf-choice"><input type="checkbox" name={name} value={o} defaultChecked={picked.includes(o)} disabled={disabled} />{o}</label>
                ))}
              </div>
              {notes}
            </fieldset>
          );
        }
        if (q.type === "checkbox") {
          return (
            <div key={`${q.id}-${text}`} className="pf-field">
              <label className="pf-choice"><input type="checkbox" {...common} defaultChecked={text === "on"} />{head}</label>
              {notes}
            </div>
          );
        }
        return (
          <div key={q.id} className="pf-field">
            <label htmlFor={inputId} className="pf-label">{head}</label>
            {q.type === "long_text" ? <textarea {...common} key={text} defaultValue={text} maxLength={5000} rows={4} />
              : q.type === "select" ? (
                <select {...common} key={text} defaultValue={text}>
                  <option value="">選んでください</option>
                  {q.options.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              ) : (
                <input {...common} key={text} defaultValue={text}
                  type={q.type === "email" ? "email" : q.type === "phone" ? "tel" : q.type === "date" ? "date" : "text"}
                  inputMode={q.type === "number" ? "decimal" : undefined}
                  autoComplete={q.id === "name" ? "name" : q.type === "email" ? "email" : q.type === "phone" ? "tel" : undefined} />
              )}
            {notes}
          </div>
        );
      })}
    </>
  );
}
