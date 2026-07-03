#!/usr/bin/env python3
"""
check-a11y.py — Deterministic accessibility checker for generated UI components.

Runs axe-core-like rules on HTML/JSX/TSX files. No LLM, no network.
Returns list of WCAG failures with line numbers. Exit 0 = pass, 1 = fail.

Usage:
    python3 check-a11y.py path/to/component.tsx
    python3 check-a11y.py --glob "src/**/*.tsx"
"""
import re
import sys
import os
import glob
from pathlib import Path

# ─── Rules ───
# Each rule: (name, description, severity, check_function)
# check_function takes (content, lines) and returns list of (line_num, message) tuples

def check_missing_alt(content, lines):
    """1.1.1 Non-text Content — all <img> must have alt attribute."""
    issues = []
    for i, line in enumerate(lines, 1):
        # Find <img> tags without alt
        imgs = re.finditer(r'<img[^>]*>', line, re.IGNORECASE)
        for m in imgs:
            tag = m.group()
            if 'alt=' not in tag.lower():
                issues.append((i, f"Missing alt attribute: {tag[:60]}..."))
    return issues

def check_div_onclick(content, lines):
    """4.1.2 — clickable divs should be buttons."""
    issues = []
    for i, line in enumerate(lines, 1):
        if re.search(r'<div[^>]*onclick', line, re.IGNORECASE):
            issues.append((i, "Clickable <div> — use <button> instead"))
        if re.search(r'<span[^>]*onclick', line, re.IGNORECASE):
            issues.append((i, "Clickable <span> — use <button> instead"))
    return issues

def check_heading_hierarchy(content, lines):
    """1.3.1 — heading hierarchy should not skip levels (h1→h3 is bad)."""
    issues = []
    headings = []
    for i, line in enumerate(lines, 1):
        for m in re.finditer(r'<h([1-6])', line, re.IGNORECASE):
            level = int(m.group(1))
            headings.append((i, level))
    
    prev_level = 0
    for line_num, level in headings:
        if prev_level > 0 and level > prev_level + 1:
            issues.append((line_num, f"Heading hierarchy skip: h{prev_level} → h{level}"))
        prev_level = level
    return issues

def check_label_association(content, lines):
    """3.3.2 — form inputs should have associated labels."""
    issues = []
    for i, line in enumerate(lines, 1):
        # Find <input> without id (can't be associated with label)
        inputs = re.finditer(r'<input[^>]*>', line, re.IGNORECASE)
        for m in inputs:
            tag = m.group()
            if 'type="hidden"' in tag.lower() or "type='hidden'" in tag.lower():
                continue
            if 'id=' not in tag.lower() and 'aria-label' not in tag.lower() and 'aria-labelledby' not in tag.lower():
                if '<label' not in line.lower():
                    issues.append((i, f"Input without id or aria-label: {tag[:60]}..."))
    return issues

def check_button_accessible_name(content, lines):
    """4.1.2 — buttons must have accessible names."""
    issues = []
    # Find <button> tags and check they have text or aria-label
    for i, line in enumerate(lines, 1):
        buttons = re.finditer(r'<button[^>]*>(.*?)</button>', line, re.IGNORECASE | re.DOTALL)
        for m in buttons:
            attrs = m.group(0).split('>')[0]
            inner = m.group(1).strip()
            if not inner and 'aria-label' not in attrs.lower() and 'aria-labelledby' not in attrs.lower():
                issues.append((i, "Button without accessible name (no text, no aria-label)"))
    return issues

def check_outline_none(content, lines):
    """2.4.7 — outline:none without :focus-visible replacement."""
    issues = []
    has_focus_visible = ':focus-visible' in content or ':focus' in content
    for i, line in enumerate(lines, 1):
        if re.search(r'outline:\s*(none|0)', line, re.IGNORECASE) and 'focus-visible' not in content:
            issues.append((i, "outline: none without :focus-visible replacement"))
    return issues

def check_reduced_motion(content, lines):
    """2.3.3 — animations must have prefers-reduced-motion fallback."""
    issues = []
    has_animation = bool(re.search(r'animation\s*:|transition\s*:', content, re.IGNORECASE))
    has_reduced_motion = 'prefers-reduced-motion' in content
    if has_animation and not has_reduced_motion:
        # Find first animation/transition line
        for i, line in enumerate(lines, 1):
            if re.search(r'animation\s*:|transition\s*:', line, re.IGNORECASE):
                issues.append((i, "Animation/transition without prefers-reduced-motion fallback in file"))
                break
    return issues

def check_dark_mode(content, lines):
    """Dark mode mandatory — must have prefers-color-scheme: dark."""
    issues = []
    has_color = bool(re.search(r'background|color\s*:|bg-', content, re.IGNORECASE))
    has_dark = 'prefers-color-scheme' in content or 'dark:' in content or '.dark' in content
    if has_color and not has_dark:
        issues.append((1, "Color styles without prefers-color-scheme: dark or dark: variant"))
    return issues

def check_aria_hidden_focusable(content, lines):
    """1.4.2 — aria-hidden elements should not be focusable."""
    issues = []
    for i, line in enumerate(lines, 1):
        if 'aria-hidden="true"' in line.lower():
            if re.search(r'<a[^>]*href|<button|<input|<select|<textarea', line, re.IGNORECASE):
                issues.append((i, "aria-hidden=\"true\" on focusable element"))
    return issues

# ─── Runner ───

RULES = [
    ("missing-alt", "1.1.1 Non-text Content", "error", check_missing_alt),
    ("div-onclick", "4.1.2 Name/Role/Value", "error", check_div_onclick),
    ("heading-hierarchy", "1.3.1 Info and Relationships", "error", check_heading_hierarchy),
    ("label-association", "3.3.2 Labels or Instructions", "error", check_label_association),
    ("button-name", "4.1.2 Name/Role/Value", "error", check_button_accessible_name),
    ("outline-none", "2.4.7 Focus Visible", "error", check_outline_none),
    ("reduced-motion", "2.3.3 Animation from Interactions", "warning", check_reduced_motion),
    ("dark-mode", "Best practice", "warning", check_dark_mode),
    ("aria-hidden-focusable", "1.4.2 Audio Control", "error", check_aria_hidden_focusable),
]

def check_file(filepath):
    """Run all rules on a single file. Returns (issues_list, total_count)."""
    try:
        with open(filepath, 'r', encoding='utf-8') as f:
            content = f.read()
    except Exception as e:
        print(f"Error reading {filepath}: {e}", file=sys.stderr)
        return [], 0

    lines = content.split('\n')
    all_issues = []
    
    for rule_id, sc, severity, check_fn in RULES:
        issues = check_fn(content, lines)
        for line_num, msg in issues:
            all_issues.append({
                'file': filepath,
                'line': line_num,
                'rule': rule_id,
                'sc': sc,
                'severity': severity,
                'message': msg,
            })
    
    return all_issues, len([i for i in all_issues if i['severity'] == 'error'])

def main():
    if len(sys.argv) < 2:
        print("Usage: check-a11y.py <file-or-glob>")
        print("       check-a11y.py --glob 'src/**/*.tsx'")
        sys.exit(2)
    
    args = sys.argv[1:]
    files = []
    
    if args[0] == '--glob':
        if len(args) < 2:
            print("Error: --glob requires a pattern", file=sys.stderr)
            sys.exit(2)
        files = glob.glob(args[1], recursive=True)
    else:
        for arg in args:
            if os.path.isfile(arg):
                files.append(arg)
            elif os.path.isdir(arg):
                files.extend(glob.glob(os.path.join(arg, '**/*.{tsx,jsx,html,vue,svelte}'), recursive=True))
    
    if not files:
        print("No files to check.", file=sys.stderr)
        sys.exit(2)
    
    total_errors = 0
    total_warnings = 0
    all_issues = []
    
    for f in files:
        issues, err_count = check_file(f)
        all_issues.extend(issues)
        total_errors += err_count
        total_warnings += len(issues) - err_count
    
    # Print results
    if not all_issues:
        print(f"✓ {len(files)} file(s) checked. No accessibility issues found.")
        sys.exit(0)
    
    print(f"Checked {len(files)} file(s). Found {total_errors} error(s), {total_warnings} warning(s).\n")
    
    for issue in all_issues:
        icon = "❌" if issue['severity'] == 'error' else "⚠️"
        print(f"{icon} {issue['file']}:{issue['line']} [{issue['rule']}] {issue['message']}")
        print(f"   WCAG SC: {issue['sc']}")
        print()
    
    if total_errors > 0:
        print(f"\n💀 {total_errors} accessibility error(s). Fix before shipping.")
        sys.exit(1)
    else:
        print(f"\n⚠️  {total_warnings} warning(s). Review recommended.")
        sys.exit(0)

if __name__ == '__main__':
    main()
