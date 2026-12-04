export function isEmailSendButton(label: string) {
  return label.split("|").some((part) => /^\s*(?:send(?: (?:email|e-mail|message))?)(?:\s*\([^)]{1,25}\))?\s*$/i.test(part));
}
