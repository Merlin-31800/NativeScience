import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import {
  buildSpawnRolesDescription,
  loadAgentRoles,
  parseAgentRoleFile,
} from '../src/main/agent/subagents/roles'

describe('R9 agent roles (契约-子代理系统R9 §5.1, B1–B4)', () => {
  let tempWorkspace: string
  let tempHome: string

  beforeEach(() => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r9-roles-'))
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-r9-home-'))
  })

  afterEach(() => {
    for (const dir of [tempWorkspace, tempHome]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  })

  it('B1: parses a valid role file with every supported field (contract-documented nested tools.deny)', () => {
    const raw = `---
name: researcher
description: Deep codebase researcher with a locked model
model: big-model
maxTurns: 9
tools:
  deny:
    - Bash
    - Write
---

You are a meticulous researcher. Always cite file paths.
`
    const { role, warnings } = parseAgentRoleFile('researcher.md', raw)
    expect(warnings).toEqual([])
    expect(role).toBeDefined()
    expect(role!.name).toBe('researcher')
    expect(role!.description).toBe('Deep codebase researcher with a locked model')
    expect(role!.model).toBe('big-model')
    expect(role!.maxTurns).toBe(9)
    expect(role!.tools).toEqual({ deny: ['Bash', 'Write'] })
    expect(role!.developerInstructions).toContain('meticulous researcher')
  })

  it('B1b: multi-line block-scalar description works; flat deny shorthand is rejected (canonical-format round)', () => {
    const { role, warnings } = parseAgentRoleFile(
      'terse.md',
      '---\ndescription: >\n  A long folded description\n  spanning multiple lines\ntools:\n  - Bash\n---\nbody'
    )
    expect(role!.description).toBe('A long folded description spanning multiple lines')
    // 收敛轮:平铺 '- name' 简写不再应用——单一规范格式为 tools: + deny: 嵌套
    expect(role!.tools).toBeUndefined()
    expect(warnings.join('\n')).toContain("flat '- name' list under tools is not applied")
  })

  it('B1c: inline tools map and invalid maxTurns are rejected loudly (fail-closed, no silent widening)', () => {
    const inline = parseAgentRoleFile('inline.md', '---\ndescription: x\ntools: { deny: ["Bash"] }\n---\nbody')
    expect(inline.role).toBeDefined()
    expect(inline.role!.tools).toBeUndefined() // deny NOT silently applied…
    expect(inline.warnings.join('\n')).toContain('inline tools map is not supported') // …and loudly warned

    const zero = parseAgentRoleFile('zero.md', '---\ndescription: x\nmaxTurns: 0\n---\nbody')
    expect(zero.role!.maxTurns).toBeUndefined()
    expect(zero.warnings.join('\n')).toContain('invalid maxTurns')

    const listOverScalar = parseAgentRoleFile('mix.md', '---\ndescription: hello\n- stray\n---\nbody')
    expect(typeof listOverScalar.role!.description).toBe('string') // stray list item never overwrites the scalar
  })

  it('B1d: every unrecognized tools shape warns instead of silently dropping the deny list (round-2 review)', () => {
    // YAML flow sequence under tools
    const flow = parseAgentRoleFile('flow.md', '---\ndescription: x\ntools: [Bash, Write]\n---\nbody')
    expect(flow.role!.tools).toBeUndefined()
    expect(flow.warnings.join('\n')).toContain('unrecognized tools value')
    // bare scalar
    const scalar = parseAgentRoleFile('scalar.md', '---\ndescription: x\ntools: everything\n---\nbody')
    expect(scalar.warnings.join('\n')).toContain('unrecognized tools value')
    // inline flow list under nested deny (value form, lands top-level)
    const nestedFlow = parseAgentRoleFile('nf.md', '---\ndescription: x\ntools:\n  deny: [Bash]\n---\nbody')
    expect(nestedFlow.role!.tools).toBeUndefined()
    expect(nestedFlow.warnings.join('\n')).toContain('tools.deny value')
    // same-indent deny (mis-nested to top level)
    const flatDeny = parseAgentRoleFile('fd.md', '---\ndescription: x\ntools:\ndeny:\n  - Bash\n---\nbody')
    expect(flatDeny.role!.tools).toBeUndefined()
    expect(flatDeny.warnings.join('\n')).toContain("top-level 'deny'")
    // mixed: nested deny applies; flat shorthand items are rejected loudly
    // (canonical-format round — no union semantics anymore)
    const mixed = parseAgentRoleFile('mx.md', '---\ndescription: x\ntools:\n  - Bash\n  deny:\n    - Write\n---\nbody')
    expect(mixed.role!.tools).toEqual({ deny: ['Write'] })
    expect(mixed.warnings.join('\n')).toContain("flat '- name' list under tools is not applied")
  })

  it('B1f: list-item content shapes are cleaned or warned (round-3 review)', () => {
    // Quoted items (contract-documented format + standard YAML quoting) apply cleanly.
    const quoted = parseAgentRoleFile(
      'quoted.md',
      '---\ndescription: x\ntools:\n  deny:\n    - "Bash"\n    - Write\n---\nbody'
    )
    expect(quoted.role!.tools).toEqual({ deny: ['Bash', 'Write'] })
    expect(quoted.warnings).toEqual([])

    // Trailing comments are stripped from bare items (nested canonical form).
    const commented = parseAgentRoleFile('c.md', '---\ndescription: x\ntools:\n  deny:\n    - Bash # the shell\n---\nbody')
    expect(commented.role!.tools).toEqual({ deny: ['Bash'] })
    expect(commented.warnings).toEqual([])

    // Comment LINES inside a list no longer truncate its remaining items.
    const commentLine = parseAgentRoleFile(
      'cl.md',
      '---\ndescription: x\ntools:\n  deny:\n    # deny the shell\n    - Bash\n    - Write\n---\nbody'
    )
    expect(commentLine.role!.tools).toEqual({ deny: ['Bash', 'Write'] })
    expect(commentLine.warnings).toEqual([])

    // Map-shaped items are not tool names — warned, not applied.
    const mapItem = parseAgentRoleFile('mi.md', '---\ndescription: x\ntools:\n  deny:\n    - name: Write\n---\nbody')
    expect(mapItem.role!.tools).toBeUndefined()
    expect(mapItem.warnings.join('\n')).toContain("entry 'name: Write'")

    // A literal dotted key (inline value form) lands where the non-array warning catches it.
    const dotted = parseAgentRoleFile('dk.md', '---\ndescription: x\ntools.deny: [Bash]\n---\nbody')
    expect(dotted.role!.tools).toBeUndefined()
    expect(dotted.warnings.join('\n')).toContain('tools.deny')

    // A literal dotted key with a LIST value is rejected too — one spelling
    // only (canonical-format round, supersedes round-6 equivalence).
    const dottedList = parseAgentRoleFile('dkl.md', '---\ndescription: x\ntools.deny:\n  - Bash\n---\nbody')
    expect(dottedList.role!.tools).toBeUndefined()
    expect(dottedList.warnings.join('\n')).toContain('tools.deny')

    // Unknown sibling keys under tools warn instead of leaking to top level.
    const sibling = parseAgentRoleFile(
      'sib.md',
      '---\ndescription: x\ntools:\n  deny:\n    - Bash\n  allow:\n    - Write\n---\nbody'
    )
    expect(sibling.role!.tools).toEqual({ deny: ['Bash'] })
    expect(sibling.warnings.join('\n')).toContain("key 'allow' under tools")
    expect(sibling.role!.model).toBeUndefined() // nothing leaked into the model lock

    // UTF-8 BOM (Windows editors) must not reject the whole file.
    const bom = parseAgentRoleFile('bom.md', '\uFEFF---\ndescription: bom role\n---\nbody')
    expect(bom.role!.description).toBe('bom role')
    expect(bom.warnings).toEqual([])

    // Block-scalar sibling keys under tools: warned, content swallowed, and
    // the real deny list still applies (round-4 review).
    const blockModel = parseAgentRoleFile(
      'bm.md',
      '---\ndescription: x\ntools:\n  model: >\n    gpt-9\n  deny:\n    - Bash\n---\nbody'
    )
    expect(blockModel.role!.tools).toEqual({ deny: ['Bash'] })
    expect(blockModel.role!.model).toBeUndefined() // no leak into the model lock
    expect(blockModel.warnings.join('\n')).toContain("key 'model' under tools")

    const blockDeny = parseAgentRoleFile('bd.md', '---\ndescription: x\ntools:\n  deny: |\n    Bash\n---\nbody')
    expect(blockDeny.role!.tools).toBeUndefined()
    expect(blockDeny.warnings.join('\n')).toContain('block scalar for tools.deny')

    // Flow-collection values for scalar fields warn instead of becoming a
    // garbage model lock or name.
    const modelFlow = parseAgentRoleFile('mf.md', '---\ndescription: x\nmodel: [a, b]\n---\nbody')
    expect(modelFlow.role!.model).toBeUndefined()
    expect(modelFlow.warnings.join('\n')).toContain('non-scalar model value')
    const nameFlow = parseAgentRoleFile('nf.md', '---\ndescription: x\nname: [a]\n---\nbody')
    expect(nameFlow.role!.name).toBe('nf')
    expect(nameFlow.warnings.join('\n')).toContain('non-scalar name value')

    // Unbalanced flow brackets are also rejected (round-5 P2 closure).
    const unbalanced = parseAgentRoleFile('ub.md', '---\ndescription: x\nmodel: [a\n---\nbody')
    expect(unbalanced.role!.model).toBeUndefined()
    expect(unbalanced.warnings.join('\n')).toContain('non-scalar model value')

    // Two-level unknown keys under tools can never smuggle a model lock out,
    // and every dropped list is accompanied by a warning (round-5 P2 closure).
    const deepNested = parseAgentRoleFile(
      'dn.md',
      '---\ndescription: x\ntools:\n  deny:\n    - Bash\n  nested:\n    model: >\n      m\n  deny2:\n    - Write\n---\nbody'
    )
    expect(deepNested.role!.tools).toEqual({ deny: ['Bash'] })
    expect(deepNested.role!.model).toBeUndefined()
    const deepWarns = deepNested.warnings.join('\n')
    expect(deepWarns).toContain("key 'nested' under tools")
    expect(deepWarns).toContain("key 'model' under tools")
    expect(deepWarns).toContain("key 'deny2' under tools")

    // An unknown FIRST child of tools (before any deny) warns too (round-6 P2).
    const firstChild = parseAgentRoleFile(
      'fc.md',
      '---\ndescription: x\ntools:\n  allow:\n    - Write\n  deny:\n    - Bash\n---\nbody'
    )
    expect(firstChild.role!.tools).toEqual({ deny: ['Bash'] })
    expect(firstChild.warnings.join('\n')).toContain("key 'allow' under tools")

    // Quoted item with a trailing comment applies cleanly (nested form, round-6 P2).
    const quotedComment = parseAgentRoleFile(
      'qc.md',
      '---\ndescription: x\ntools:\n  deny:\n    - \'Write\'   # note\n---\nbody'
    )
    expect(quotedComment.role!.tools).toEqual({ deny: ['Write'] })
    expect(quotedComment.warnings).toEqual([])

    // Stray indented scalar keys warn (fail-loud) while still applying (round-6 P3).
    const orphan = parseAgentRoleFile('or.md', '---\ndescription: x\n  model: evil\n---\nbody')
    expect(orphan.role!.model).toBe('evil')
    expect(orphan.warnings.join('\n')).toContain('outside any block')
  })

  it('B1e: block scalars survive blank lines and never leak pseudo-keys from their body', () => {
    const twoParagraphs = parseAgentRoleFile(
      'para.md',
      '---\ndescription: >\n  first paragraph\n\n  second paragraph\n---\nbody'
    )
    expect(twoParagraphs.role!.description).toContain('first paragraph')
    expect(twoParagraphs.role!.description).toContain('second paragraph')
    expect(twoParagraphs.role!.tools).toBeUndefined() // prose stays prose

    // Blank line inside a nested deny list must not drop the items either.
    const blankInList = parseAgentRoleFile('bl.md', '---\ndescription: x\ntools:\n  deny:\n\n    - Bash\n---\nbody')
    expect(blankInList.role!.tools).toEqual({ deny: ['Bash'] })
    expect(blankInList.warnings).toEqual([])
  })

  it('B2: role file without description is skipped fail-closed with a warning', () => {
    const { role, warnings } = parseAgentRoleFile(
      'nodesc.md',
      '---\nname: nodesc\n---\nBody without description'
    )
    expect(role).toBeUndefined()
    expect(warnings.join('\n')).toContain('description')

    fs.mkdirSync(path.join(tempWorkspace, '.nexus', 'agents'), { recursive: true })
    fs.writeFileSync(path.join(tempWorkspace, '.nexus', 'agents', 'nodesc.md'), '---\nname: nodesc\n---\nbody')
    const { roles, warnings: loadWarnings } = loadAgentRoles(tempWorkspace, tempHome)
    expect(roles.has('nodesc')).toBe(false)
    expect(loadWarnings.length).toBe(1)
    // Built-ins are still present.
    expect(roles.has('general')).toBe(true)
  })

  it('B3: project role wins over user role, user wins over built-in (same name)', () => {
    fs.mkdirSync(path.join(tempWorkspace, '.nexus', 'agents'), { recursive: true })
    fs.mkdirSync(path.join(tempHome, '.nexus', 'agents'), { recursive: true })
    fs.writeFileSync(
      path.join(tempWorkspace, '.nexus', 'agents', 'a.md'),
      '---\ndescription: project variant\n---\nbody'
    )
    fs.writeFileSync(
      path.join(tempHome, '.nexus', 'agents', 'b.md'),
      '---\ndescription: user variant\n---\nbody'
    )
    // Same name in both scopes: project wins.
    fs.writeFileSync(
      path.join(tempHome, '.nexus', 'agents', 'a.md'),
      '---\ndescription: user variant of a\n---\nbody'
    )
    // User overrides a built-in name.
    fs.writeFileSync(
      path.join(tempHome, '.nexus', 'agents', 'explore.md'),
      '---\ndescription: customized explorer\n---\nbody'
    )
    const { roles } = loadAgentRoles(tempWorkspace, tempHome)
    expect(roles.get('a')?.description).toBe('project variant')
    expect(roles.get('b')?.description).toBe('user variant')
    expect(roles.get('explore')?.description).toBe('customized explorer')
    expect(roles.get('explore')?.builtin).toBeUndefined()
  })

  it('B4: spawn description lists user roles first, built-ins after', () => {
    fs.mkdirSync(path.join(tempWorkspace, '.nexus', 'agents'), { recursive: true })
    fs.writeFileSync(
      path.join(tempWorkspace, '.nexus', 'agents', 'zeta.md'),
      '---\ndescription: custom zeta role\n---\nbody'
    )
    const { roles } = loadAgentRoles(tempWorkspace, tempHome)
    const text = buildSpawnRolesDescription(roles)
    expect(text).toContain('Available roles:')
    const zetaIdx = text.indexOf('`zeta`')
    const generalIdx = text.indexOf('`general`')
    expect(zetaIdx).toBeGreaterThan(-1)
    expect(generalIdx).toBeGreaterThan(zetaIdx)
  })
})
