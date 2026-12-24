// The plugin's hooks module (a Claude Code mod), declared under "modules" in
// hooks.json. Claude Code takes one per plugin: a second entry is refused, and
// every hook of the plugin with it, so this one registers both parts.
import { register as ownerWords } from './owner-words.ts'
import { register as reads } from './reads.ts'

export function register(on: any): void {
  ownerWords(on)
  reads(on)
}
