import { expect, it } from 'vitest'
import { draftPreferences, effectiveAgentPreferences, validateAgentPreferences } from './agent-scale'
import { DEFAULT_WRITING_CONTENT_PREFERENCES as off } from './writing-preferences'

const auto = { ...off, automaticScale: true as const, adultCharactersConfirmed: true }
it('keeps automatic settings separate from job preferences', () => {
  expect(validateAgentPreferences(auto).preferences).toEqual(auto)
  expect(validateAgentPreferences({ ...auto, automaticScale: 'yes' }).error).toBeTruthy()
  expect(validateAgentPreferences({ ...auto, adultContentMode: 'explicit', intimacyWeight: 'low' }).error).toBeTruthy()
  expect(draftPreferences(auto, undefined)).toEqual(off)
  expect(draftPreferences(auto, 'regular')).toEqual(off)
  expect(draftPreferences(auto, 'adult')).toEqual({ ...off, adultContentMode: 'explicit', intimacyWeight: 'medium', adultCharactersConfirmed: true })
})
it('requires both access and adult character confirmation and never upgrades off', () => {
  expect(draftPreferences(off, 'adult')).toEqual(off)
  expect(draftPreferences({ ...auto, adultCharactersConfirmed: false }, 'adult')).toEqual(off)
  expect(draftPreferences(effectiveAgentPreferences(auto, false), 'adult')).toEqual(off)
  const explicit = draftPreferences(auto, 'adult')
  expect(effectiveAgentPreferences(explicit, false)).toEqual(off)
  expect(draftPreferences(effectiveAgentPreferences(explicit, true), 'regular')).toEqual(explicit)
})
