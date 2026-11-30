// Every Bot API method that sends a message, in one list: the tests' stand-in
// for Telegram (telegram-preload.ts) counts each as a send and answers it with
// a message, and the tests that count sends read the same list, so a method
// added here reaches every reader at once.
export const SENDS = ['sendMessage', 'sendPhoto', 'sendAnimation', 'sendDocument', 'sendRichMessage', 'sendMediaGroup']
