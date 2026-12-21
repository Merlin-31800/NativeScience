// @vitest-environment happy-dom
import React from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProjectBrowser,
  type ProjectDetail
} from '../../src/renderer/src/components/ProjectDetailDrawer'

const projects: ProjectDetail[] = [
  {
    id: 'atlas-browser',
    title: 'ATLAS Browser',
    thumbnailUrl: '/atlas.png',
    tags: ['Electron', 'TypeScript'],
    repositoryUrl: 'https://github.com/example/atlas',
    summary: '项目化的 AI 浏览器工作区。',
    features: ['网页、任务、笔记和书签整合', 'Agent 可以操作网页']
  },
  {
    id: 'nebula',
    title: 'Nebula',
    thumbnailUrl: '/nebula.png',
    tags: ['Electron'],
    summary: '多标签 AI 浏览器。',
    features: ['支持多标签浏览']
  }
]

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ProjectBrowser', () => {
  it('opens the clicked project and renders its detail fields', () => {
    render(<ProjectBrowser projects={projects} />)

    fireEvent.click(screen.getByTestId('project-card-atlas-browser'))

    const drawer = screen.getByTestId('project-detail-drawer')
    const drawerQueries = within(drawer)
    expect(drawerQueries.getByTestId('project-detail-title').textContent).toBe('ATLAS Browser')
    expect(drawerQueries.getByText('Electron')).toBeTruthy()
    expect(drawerQueries.getByText('项目化的 AI 浏览器工作区。')).toBeTruthy()
    expect(drawerQueries.getByText('网页、任务、笔记和书签整合')).toBeTruthy()
    expect(drawerQueries.getByRole('link', { name: /GitHub 仓库/ }).getAttribute('href')).toBe(
      'https://github.com/example/atlas'
    )
  })

  it('updates the same drawer with the newly clicked project', () => {
    render(<ProjectBrowser projects={projects} />)

    fireEvent.click(screen.getByTestId('project-card-atlas-browser'))
    fireEvent.click(screen.getByTestId('project-card-nebula'))

    const drawer = screen.getByTestId('project-detail-drawer')
    const drawerQueries = within(drawer)
    expect(drawerQueries.getByTestId('project-detail-title').textContent).toBe('Nebula')
    expect(drawerQueries.queryByText('项目化的 AI 浏览器工作区。')).toBeNull()
    expect(drawerQueries.queryByRole('link', { name: /GitHub 仓库/ })).toBeNull()
  })

  it('closes from the button and Escape, then restores focus to the card', async () => {
    render(<ProjectBrowser projects={projects} />)
    const card = screen.getByTestId('project-card-atlas-browser')

    fireEvent.click(card)
    fireEvent.click(screen.getByTestId('project-detail-close'))
    expect(screen.queryByTestId('project-detail-drawer')).toBeNull()

    fireEvent.click(card)
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    expect(screen.queryByTestId('project-detail-drawer')).toBeNull()

    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
    expect(document.activeElement).toBe(card)
  })

  it('opens from Enter and Space on the card', () => {
    render(<ProjectBrowser projects={projects} />)
    const card = screen.getByTestId('project-card-atlas-browser')

    fireEvent.keyDown(card, { key: 'Enter' })
    expect(screen.getByTestId('project-detail-title').textContent).toBe('ATLAS Browser')

    fireEvent.click(screen.getByTestId('project-detail-close'))
    fireEvent.keyDown(card, { key: ' ' })
    expect(screen.getByTestId('project-detail-title').textContent).toBe('ATLAS Browser')
  })

  it('opens when the project title inside the conversation card is clicked', () => {
    render(<ProjectBrowser projects={projects} />)

    fireEvent.click(screen.getByTestId('project-card-title-atlas-browser'))

    expect(screen.getByTestId('project-detail-title').textContent).toBe('ATLAS Browser')
  })

  it('omits optional repository and summary fields when absent', () => {
    render(<ProjectBrowser projects={[projects[1]]} />)

    fireEvent.click(screen.getByTestId('project-card-nebula'))

    expect(screen.queryByRole('link', { name: /GitHub 仓库/ })).toBeNull()
    expect(screen.getByTestId('project-detail-drawer').textContent).toContain('多标签 AI 浏览器。')
  })
})
