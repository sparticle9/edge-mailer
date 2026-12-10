import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAIL_SIZE_LIMITS,
  MailSizeLimitError,
  resolveMailSizeLimits,
  type MailSizeLimits,
} from '../../src/limits'

describe('resolveMailSizeLimits', () => {
  it('returns independent defaults', () => {
    const limits = resolveMailSizeLimits()
    expect(limits).toEqual(DEFAULT_MAIL_SIZE_LIMITS)
    expect(resolveMailSizeLimits({})).toEqual(limits)
    limits.maxAttachments = 1
    expect(resolveMailSizeLimits().maxAttachments).toBe(50)
  })

  it('clamps omitted byte caps when lowering just the message cap', () => {
    expect(resolveMailSizeLimits({ maxMessageBytes: 100 })).toEqual({
      maxMessageBytes: 100,
      maxTotalAttachmentBytes: 100,
      maxAttachmentBytes: 100,
      maxAttachments: 50,
    })
    expect(
      resolveMailSizeLimits({ maxTotalAttachmentBytes: 20 }).maxAttachmentBytes,
    ).toBe(20)
  })

  it.each([
    'maxMessageBytes',
    'maxAttachmentBytes',
    'maxTotalAttachmentBytes',
    'maxAttachments',
  ] as const)('requires %s to be a positive safe integer', key => {
    for (const value of [
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => resolveMailSizeLimits({ [key]: value })).toThrow(
        `${key} must be a positive safe integer`,
      )
    }
  })

  it.each<MailSizeLimits>([
    { maxMessageBytes: 10, maxTotalAttachmentBytes: 11 },
    { maxMessageBytes: 10, maxAttachmentBytes: 11 },
    { maxTotalAttachmentBytes: 10, maxAttachmentBytes: 11 },
  ])('rejects contradictory explicit byte caps: %j', limits => {
    expect(() => resolveMailSizeLimits(limits)).toThrow('must not exceed')
  })

  it('accepts equal bounds and preserves structured errors', () => {
    expect(
      resolveMailSizeLimits({
        maxAttachmentBytes: 10,
        maxTotalAttachmentBytes: 10,
        maxMessageBytes: 10,
        maxAttachments: 1,
      }).maxMessageBytes,
    ).toBe(10)
    const error = new MailSizeLimitError('too large', {
      limit: 'maxAttachmentBytes',
      max: 10,
      actual: 11,
      attachmentFilename: 'test.bin',
    })
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      name: 'MailSizeLimitError',
      limit: 'maxAttachmentBytes',
      max: 10,
      actual: 11,
      attachmentFilename: 'test.bin',
    })
  })
})
