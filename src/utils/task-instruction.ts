/**
 * The sentence every execute_prompt dispatch passes to the member's LLM CLI.
 *
 * Every dispatch writes its prompt to the same file, so a RESUMED session has
 * this exact sentence, and the old contents of that file, in its history
 * already: it can answer from memory without reading the new message. A resumed
 * dispatch therefore says that the file changed. A fresh one never does.
 *
 * Plain words only (no quotes, apostrophes, `$` or backticks): the sentence is
 * put inside bash, PowerShell and cmd quoting.
 *
 * @param where    the prompt file as the CLI should find it
 * @param resumed  true only when this command line really resumes a session
 */
export function taskInstruction(where: string, resumed: boolean): string {
  const base = `Your task is described in ${where}. Read that file first, then execute the task.`;
  return resumed
    ? `${base} The file now holds a new message, different from the one you read earlier in this session, so read it again before you answer.`
    : base;
}
