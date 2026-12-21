import React, { useEffect, useRef } from 'react'
import { ExternalLink, X } from 'lucide-react'

export interface ProjectDetail {
  id: string
  title: string
  thumbnailUrl: string
  badge?: string
  tags: string[]
  repositoryUrl?: string
  summary?: string
  features: string[]
  body?: string
  sections?: ProjectDetailSection[]
}

export interface ProjectDetailSection {
  heading: string
  paragraphs: string[]
  bullets?: string[]
}

export interface ProjectDetailDrawerProps {
  project: ProjectDetail | null
  onClose: () => void
}

/**
 * The detail surface opened by a project card.  The component intentionally
 * renders structured text fields instead of injecting HTML so card data can be
 * supplied by a host without creating an XSS boundary.
 */
export const ProjectDetailDrawer: React.FC<ProjectDetailDrawerProps> = ({ project, onClose }) => {
  const closeButtonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!project) return

    closeButtonRef.current?.focus()

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [project, onClose])

  if (!project) return null

  return (
    <aside
      className="project-detail-drawer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-detail-title"
      data-testid="project-detail-drawer"
    >
      <div className="project-detail-drawer-content">
        <div className="project-detail-hero">
          <img className="project-detail-image" src={project.thumbnailUrl} alt="" />
          <button
            ref={closeButtonRef}
            type="button"
            className="project-detail-close"
            aria-label="关闭项目详情"
            data-testid="project-detail-close"
            onClick={onClose}
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>

        <div className="project-detail-copy">
          <h2
            id="project-detail-title"
            className="project-detail-drawer-title"
            data-testid="project-detail-title"
          >
            {project.title}
          </h2>

          {project.tags.length > 0 && (
            <div className="project-detail-tags" aria-label="技术标签">
              {project.tags.map((tag) => (
                <span key={tag} className="project-detail-tag">
                  {tag}
                </span>
              ))}
            </div>
          )}

          {project.repositoryUrl && (
            <a
              className="project-detail-repository"
              href={project.repositoryUrl}
              target="_blank"
              rel="noreferrer"
            >
              GitHub 仓库
              <ExternalLink aria-hidden="true" size={14} />
            </a>
          )}

          {project.summary && <p className="project-detail-summary">{project.summary}</p>}

          {project.sections?.map((section) => (
            <section className="project-detail-section" key={section.heading}>
              <h3 className="project-detail-section-heading">{section.heading}</h3>
              {section.paragraphs.map((paragraph) => (
                <p className="project-detail-section-paragraph" key={paragraph}>{paragraph}</p>
              ))}
              {section.bullets && section.bullets.length > 0 && (
                <ul className="project-detail-features">
                  {section.bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
                </ul>
              )}
            </section>
          ))}

          {!project.sections && project.features.length > 0 && (
            <ul className="project-detail-features">
              {project.features.map((feature) => <li key={feature}>{feature}</li>)}
            </ul>
          )}

          {project.body && <p className="project-detail-body">{project.body}</p>}
        </div>
      </div>
    </aside>
  )
}

export interface ProjectCardProps {
  project: ProjectDetail
  onSelect: (project: ProjectDetail, trigger: HTMLElement) => void
}

export const ProjectCard: React.FC<ProjectCardProps> = ({ project, onSelect }) => {
  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onSelect(project, event.currentTarget)
  }

  return (
    <article
      className="project-card"
      role="button"
      tabIndex={0}
      data-testid={`project-card-${project.id}`}
      aria-label={`查看 ${project.title} 详情`}
      onClick={(event) => onSelect(project, event.currentTarget)}
      onKeyDown={handleKeyDown}
    >
      <img className="project-card-image" src={project.thumbnailUrl} alt="" />
      <div className="project-card-content">
        <h3
          className="project-card-title"
          data-testid={`project-card-title-${project.id}`}
        >
          {project.title}
        </h3>
        {project.badge && <span className="project-card-badge">{project.badge}</span>}
        {project.tags.length > 0 && <p className="project-card-meta">{project.tags.join(' · ')}</p>}
        {project.repositoryUrl && (
          <a
            className="project-card-repository"
            href={project.repositoryUrl}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
          >
            GitHub 仓库 ↗
          </a>
        )}
        {project.features.length > 0 && (
          <ul className="project-card-features">
            {project.features.map((feature) => <li key={feature}>{feature}</li>)}
          </ul>
        )}
      </div>
    </article>
  )
}

export interface ProjectBrowserProps {
  projects: readonly ProjectDetail[]
}

/** Self-contained host for a project card list and its local detail state. */
export const ProjectBrowser: React.FC<ProjectBrowserProps> = ({ projects }) => {
  const [selectedProject, setSelectedProject] = React.useState<ProjectDetail | null>(null)
  const triggerRef = useRef<HTMLElement | null>(null)

  const closeProject = React.useCallback(() => {
    setSelectedProject(null)
    requestAnimationFrame(() => triggerRef.current?.focus())
  }, [])

  const selectProject = React.useCallback((project: ProjectDetail, trigger: HTMLElement) => {
    triggerRef.current = trigger
    setSelectedProject(project)
  }, [])

  return (
    <section className="project-browser" aria-label="项目列表">
      <div className="project-browser-grid">
        {projects.map((project) => (
          <ProjectCard key={project.id} project={project} onSelect={selectProject} />
        ))}
      </div>

      <ProjectDetailDrawer project={selectedProject} onClose={closeProject} />
    </section>
  )
}
