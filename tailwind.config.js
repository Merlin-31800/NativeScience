/** @type {import('tailwindcss').Config} */
export default {
  content: [
    './src/renderer/index.html',
    './src/renderer/src/**/*.{js,ts,jsx,tsx}',
    './src/packages/ui/**/*.{js,ts,jsx,tsx}'
  ],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-sans)'],
        serif: ['var(--font-serif)'],
        mono: ['var(--font-mono)']
      },
      colors: {
        agent: {
          bg: '#121316',
          panel: '#1a1b1f',
          border: '#2a2b30',
          hover: '#32343b',
          accent: '#f59e0b',
          text: '#f3f4f6',
          muted: '#9ca3af'
        },
        nexus: {
          base: 'var(--bg-base)',
          sidebar: 'var(--bg-sidebar)',
          surface: 'var(--bg-surface)',
          elevated: 'var(--bg-elevated)',
          border: 'var(--border-subtle)',
          'border-strong': 'var(--border-strong)',
          text: 'var(--text-main)',
          muted: 'var(--text-muted)',
          faint: 'var(--text-faint)',
          accent: 'var(--accent)'
        },
        canvas: {
          light: '#faf8f5',
          sidebar: '#f5f1e8',
          hover: 'rgba(180, 150, 100, 0.08)'
        }
      },
      boxShadow: {
        'ambient-sm': '0 1px 2px rgba(0, 0, 0, 0.03), 0 1px 1px rgba(0, 0, 0, 0.02)',
        'ambient-md': '0 4px 12px rgba(0, 0, 0, 0.04), 0 1px 2px rgba(0, 0, 0, 0.02)',
        'ambient-lg': '0 12px 32px rgba(0, 0, 0, 0.06), 0 2px 6px rgba(0, 0, 0, 0.03)',
        'ambient-composer': '0 16px 44px -8px rgba(0, 0, 0, 0.07), 0 0 0 1px rgba(0, 0, 0, 0.05)',
        'clay-composer': 'var(--clay-shadow)',
        'clay-card': 'var(--clay-card-shadow)'
      }
    }
  },
  plugins: []
}
