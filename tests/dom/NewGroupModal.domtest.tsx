// @vitest-environment happy-dom
/**
 * NewGroupModal DOM tests:
 * - Renders active Cats (excluding retired) with avatar badge, display_name, and subtitle
 * - Submit disabled until group name is non-empty and >= 2 members are selected
 * - Calls catsApi.createGroup, catsApi.addGroupMember, and catsRelayApi.setPrefs with exact payload
 * - Surfaces inline error cleanly on failure
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  listCats: vi.fn(),
  createGroup: vi.fn(),
  addGroupMember: vi.fn(),
}))

const mockCatsRelayApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => true),
  setPrefs: vi.fn(),
}))

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsRelayApi: { ...actual.catsRelayApi, ...mockCatsRelayApi },
  }
})

import { NewGroupModal } from '../../src/renderer/src/components/cats/NewGroupModal'
import { I18nProvider } from '../../src/renderer/src/i18n'
import type { CatGroup, CatRecord } from '../../src/renderer/src/services/catsApi'

const NOW = '2026-12-18T00:00:00Z'

function makeCat(catId: string, displayName: string, state: CatRecord['state'] = 'idle'): CatRecord {
  return {
    cat_id: catId,
    display_name: displayName,
    state,
    provider: 'openai',
    model: 'gpt-4o',
    effort: 'medium',
    permission_mode: 'controlled',
    generation: 1,
    config_version: 1,
    created_at: NOW,
    updated_at: NOW,
    last_active_at: NOW,
    archived_at: null,
  }
}

describe('NewGroupModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCatsRelayApi.isAvailable.mockReturnValue(true)
  })

  afterEach(() => {
    cleanup()
  })

  it('renders active members only, enforces >= 2 members + name, and submits exact payloads', async () => {
    const alpha = makeCat('cat-alpha', 'Alpha')
    const beta = makeCat('cat-beta', 'Beta')
    const retired = makeCat('cat-old', 'Retired Cat', 'retired')
    const createdGroup: CatGroup = {
      group_id: 'grp-research-squad',
      title: 'Research Squad',
      state: 'active',
      max_hops: 2,
      allow_broadcast: false,
      owner_cat_id: 'cat-alpha',
      created_at: NOW,
      updated_at: NOW,
    }

    mockCatsApi.createGroup.mockResolvedValue({ group: createdGroup })
    mockCatsApi.addGroupMember.mockResolvedValue({ member: { group_id: createdGroup.group_id, cat_id: 'cat-alpha', role: 'member', joined_at: NOW } })
    mockCatsRelayApi.setPrefs.mockResolvedValue({
      group_id: createdGroup.group_id,
      relay_mode: 'mentions_only',
      max_steps: 4,
      token_budget: null,
      updated_at: NOW,
    })

    const onClose = vi.fn()
    const onCreated = vi.fn()

    render(
      <I18nProvider>
        <NewGroupModal
          cats={[alpha, beta, retired]}
          onClose={onClose}
          onCreated={onCreated}
        />
      </I18nProvider>
    )

    // Active cats shown, retired cat excluded
    expect(screen.getByTestId('new-group-member-cat-alpha')).toBeTruthy()
    expect(screen.getByTestId('new-group-member-cat-beta')).toBeTruthy()
    expect(screen.queryByTestId('new-group-member-cat-old')).toBeNull()
    expect(screen.queryByTestId('new-group-relay-mode')).toBeNull()
    expect(screen.queryByTestId('new-group-max-steps')).toBeNull()

    const submitBtn = screen.getByTestId('new-group-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    // Fill name only -> still disabled (< 2 members)
    fireEvent.change(screen.getByTestId('new-group-name'), { target: { value: 'Research Squad' } })
    expect(submitBtn.disabled).toBe(true)

    // Select 1 member -> still disabled
    fireEvent.click(screen.getByTestId('new-group-member-cat-alpha'))
    expect(submitBtn.disabled).toBe(true)

    // Select 2nd member -> enabled
    fireEvent.click(screen.getByTestId('new-group-member-cat-beta'))
    expect(submitBtn.disabled).toBe(false)

    fireEvent.click(submitBtn)

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdGroup))
    expect(mockCatsApi.createGroup).toHaveBeenCalledWith({
      group_id: 'grp-research-squad',
      title: 'Research Squad',
      allow_broadcast: false,
      owner_cat_id: 'cat-alpha',
    })
    expect(mockCatsApi.addGroupMember).toHaveBeenNthCalledWith(1, 'grp-research-squad', {
      cat_id: 'cat-alpha',
      role: 'member',
    })
    expect(mockCatsApi.addGroupMember).toHaveBeenNthCalledWith(2, 'grp-research-squad', {
      cat_id: 'cat-beta',
      role: 'member',
    })
    expect(mockCatsRelayApi.setPrefs).toHaveBeenCalledWith({
      group_id: 'grp-research-squad',
      relay_mode: 'mentions_only',
    })
  })

  it('surfaces inline error when createGroup rejects', async () => {
    const alpha = makeCat('cat-alpha', 'Alpha')
    const beta = makeCat('cat-beta', 'Beta')
    mockCatsApi.createGroup.mockRejectedValue(new Error('Group already exists'))

    const onCreated = vi.fn()

    render(
      <I18nProvider>
        <NewGroupModal
          cats={[alpha, beta]}
          onClose={vi.fn()}
          onCreated={onCreated}
        />
      </I18nProvider>
    )

    fireEvent.change(screen.getByTestId('new-group-name'), { target: { value: 'Dup Group' } })
    fireEvent.click(screen.getByTestId('new-group-member-cat-alpha'))
    fireEvent.click(screen.getByTestId('new-group-member-cat-beta'))
    fireEvent.click(screen.getByTestId('new-group-submit'))

    const errBanner = await screen.findByTestId('new-group-error')
    expect(errBanner.textContent).toContain('Group already exists')
    expect(onCreated).not.toHaveBeenCalled()
  })
})
