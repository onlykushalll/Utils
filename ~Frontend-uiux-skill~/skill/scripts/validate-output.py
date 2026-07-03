#!/usr/bin/env python3
"""
validate-output.py — Structural validator for generated UI components.

Checks for:
1. Anti-patterns (the 20 from anti-patterns.md that are mechanically detectable)
2. 8-state coverage on data-bound components
3. Semantic HTML usage
4. Focus management
5. Responsive breakpoints
6. Dark mode
7. Reduced motion

No LLM, no network. Pure regex/AST checks.

Usage:
    python3 validate-output.py path/to/component.tsx
    python3 validate-output.py --glob "src/**/*.tsx"
"""
import re
import sys
import os
import glob
import argparse
from pathlib import Path

# ─── Anti-pattern checks ───

ANTI_PATTERNS = [
    {
        'id': 'AP-01',
        'name': 'Indigo/violet/purple primary without brand justification',
        'pattern': r'(bg-indigo|text-indigo|bg-purple|text-purple|bg-violet|text-violet|from-indigo|to-purple|from-violet)',
        'severity': 'error',
        'message': 'Default Tailwind color detected. Use themed tokens (bg-primary, text-accent) instead.',
    },
    {
        'id': 'AP-04',
        'name': 'Em-dash as separator in headings',
        'pattern': r'<h[1-6][^>]*>[^<]*\u2014',
        'severity': 'error',
        'message': 'Em-dash (—) in heading. Use a regular hyphen, bullet, or restructure.',
    },
    {
        'id': 'AP-05',
        'name': 'Section-number eyebrows',
        'pattern': r'(text-sm|text-xs)[^>]*>\s*\d{1,2}\s*[\u2014\u2013\-]',
        'severity': 'error',
        'message': 'Section-number eyebrow ("01 — Features") detected. Remove the number or the eyebrow.',
    },
    {
        'id': 'AP-06',
        'name': 'Version labels in heroes',
        'pattern': r'(v\d+\.\d+|Now live|New:)',
        'severity': 'warning',
        'message': 'Version label or "Now live" text detected. Remove from hero.',
    },
    {
        'id': 'AP-07',
        'name': 'Gradient text headlines',
        'pattern': r'(bg-clip-text|text-transparent).*(bg-gradient|from-|to-)',
        'severity': 'error',
        'message': 'Gradient text on heading. Use solid color.',
    },
    {
        'id': 'AP-08',
        'name': 'Glassmorphism on content surfaces',
        'pattern': r'backdrop-blur',
        'severity': 'warning',
        'message': 'backdrop-blur (glassmorphism) detected. Verify contrast and provide solid fallback.',
    },
    {
        'id': 'AP-10',
        'name': 'position: absolute for layout',
        'pattern': r'position:\s*absolute|absolute\s+left-|absolute\s+right-|absolute\s+top-|absolute\s+bottom-',
        'severity': 'warning',
        'message': 'position: absolute detected. Use Flexbox/Grid for layout; absolute only for decorative overlays.',
    },
    {
        'id': 'AP-11',
        'name': 'transition: all',
        'pattern': r'transition\s*:\s*all|transition-property\s*:\s*all|transition-all',
        'severity': 'error',
        'message': 'transition: all detected. Specify exact properties (transform, opacity).',
    },
    {
        'id': 'AP-12',
        'name': 'outline: none without :focus-visible',
        'pattern': r'outline:\s*(none|0)|outline-none',
        'severity': 'error',
        'message': 'outline: none detected. Add :focus-visible replacement.',
    },
    {
        'id': 'AP-14',
        'name': 'Missing prefers-reduced-motion',
        'pattern': r'(animation|transition)\s*:',
        'severity': 'warning',
        'message': 'Animation/transition detected. Ensure prefers-reduced-motion block exists in file.',
        'conditional': lambda content: 'prefers-reduced-motion' not in content,
    },
    {
        'id': 'AP-15',
        'name': 'Light-only design (no dark mode)',
        'pattern': r'(background|bg-|color\s*:)',
        'severity': 'warning',
        'message': 'Color styles detected. Ensure dark mode (prefers-color-scheme or dark: variant) exists.',
        'conditional': lambda content: 'prefers-color-scheme' not in content and 'dark:' not in content and '.dark' not in content,
    },
    {
        'id': 'AP-17',
        'name': 'Generic empty state ("No data")',
        'pattern': r'>(No data|No items found|Nothing here|Empty)<?',
        'severity': 'error',
        'message': 'Generic empty state. Must have headline + supportive sentence + CTA.',
    },
    {
        'id': 'AP-18',
        'name': 'Pure #000 / #fff backgrounds',
        'pattern': r'(background|bg-)\s*:?\s*(#000000|#000|black)\b',
        'severity': 'warning',
        'message': 'Pure black (#000) background. Use off-black (oklch(0.15 0 0) or #0a0a0a).',
    },
    {
        'id': 'AP-19',
        'name': 'Mixed border radii',
        'pattern': r'rounded-\[(?!4|8|16|24|32|9999)\d+px\]',
        'severity': 'warning',
        'message': 'Arbitrary border-radius value. Use the 4-token scale (4, 8, 16, 9999px).',
    },
    {
        'id': 'AP-20',
        'name': 'Animating width/height/top/left/margin/padding',
        'pattern': r'transition\s*:\s*[^;]*(width|height|top|left|margin|padding)',
        'severity': 'error',
        'message': 'Animating layout property (width/height/top/left/margin/padding). Only animate transform and opacity.',
    },
]

# ─── Layout failure checks (from layout-failures.md) ───

LAYOUT_FAILURES = [
    {
        'id': 'LF-01',
        'name': 'position: absolute for primary layout',
        'pattern': r'position\s*:\s*absolute',
        'severity': 'warning',
        'message': 'position: absolute detected. Use Flexbox/Grid for layout; absolute only for decorative overlays. See references/layout-failures.md#LF-01.',
    },
    {
        'id': 'LF-03',
        'name': 'float for layout',
        'pattern': r'float\s*:\s*(left|right)',
        'severity': 'warning',
        'message': 'float used for layout. Use Flexbox/Grid instead. float is only for text-wrapping images. See references/layout-failures.md#LF-03.',
    },
    {
        'id': 'LF-04',
        'name': 'display: table for layout',
        'pattern': r'display\s*:\s*table(-cell)?',
        'severity': 'warning',
        'message': 'display: table used for layout. Use Flexbox/Grid instead. See references/layout-failures.md#LF-04.',
    },
    {
        'id': 'LF-06',
        'name': 'Fixed pixel width on containers',
        'pattern': r'(?:^|\s)width\s*:\s*(\d{3,})px',
        'severity': 'warning',
        'message': 'Fixed pixel width on container — use max-width instead so it shrinks on mobile. See references/layout-failures.md#LF-06.',
        'value_check': lambda m: int(m.group(1)) >= 300,  # only flag widths >= 300px
    },
    {
        'id': 'LF-08',
        'name': 'Missing box-sizing reset',
        'pattern': r'width\s*:\s*100%',
        'severity': 'warning',
        'message': 'width: 100% used — ensure box-sizing: border-box is set globally, or padding will cause overflow. See references/layout-failures.md#LF-08.',
        'conditional': lambda content: 'box-sizing' not in content,
    },
    {
        'id': 'LF-13',
        'name': 'overflow: hidden on body',
        'pattern': r'(?:^|\s)body\s*\{[^}]*overflow\s*:\s*hidden',
        'severity': 'error',
        'message': 'overflow: hidden on body — kills position: sticky. Fix the overflow source instead. See references/layout-failures.md#LF-13.',
    },
    {
        'id': 'LF-15',
        'name': 'Modal without max-height',
        'pattern': r'(?:modal|dialog)[^{]*\{[^}]*position\s*:\s*(?:fixed|absolute)',
        'severity': 'warning',
        'message': 'Modal/dialog with fixed/absolute positioning — ensure max-height: 90vh and scrollable body. See references/layout-failures.md#LF-15.',
        'conditional': lambda content: 'max-height' not in content and '90vh' not in content,
    },
    {
        'id': 'LF-17',
        'name': 'z-index escalation (9999)',
        'pattern': r'z-index\s*:\s*(9999|99999|999999|2147483647)',
        'severity': 'error',
        'message': 'z-index: 9999+ — use a token ladder (z-10, z-20, ..., z-50). See references/layout-failures.md#LF-17.',
    },
    {
        'id': 'LF-20',
        'name': 'Arbitrary spacing values (not 8pt grid)',
        'pattern': r'(?:margin|padding|gap)\s*:\s*(\d+(?:\.\d+)?)px',
        'severity': 'warning',
        'message': 'Spacing value not on 8pt grid. Use: 4, 8, 12, 16, 24, 32, 48, 64, 88px. See references/layout-failures.md#LF-20.',
        'value_check': lambda m: float(m.group(1)) not in [4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64, 72, 80, 88, 96, 0, 1, 2],
    },
    {
        'id': 'LF-21',
        'name': 'margin for flex/grid spacing (use gap)',
        'pattern': r'display\s*:\s*(?:flex|grid)[^}]*\}',
        'severity': 'info',
        'message': 'Flex/Grid container — prefer gap over child margins. See references/layout-failures.md#LF-21.',
        'skip_if': lambda content: 'gap' in content,
    },
    {
        'id': 'LF-28',
        'name': 'line-height for vertical centering',
        'pattern': r'(?:height|line-height)\s*:\s*(\d+)px[^}]*line-height\s*:\s*\1px',
        'severity': 'warning',
        'message': 'Using line-height = height for vertical centering — use Flexbox instead. See references/layout-failures.md#LF-28.',
    },
    {
        'id': 'LF-32',
        'name': 'Desktop-first media query',
        'pattern': r'@media\s*\(\s*max-width',
        'severity': 'warning',
        'message': 'Desktop-first media query (max-width) — use mobile-first (min-width). See references/layout-failures.md#LF-32.',
    },
    {
        'id': 'LF-33',
        'name': '100vw (causes horizontal scroll)',
        'pattern': r'width\s*:\s*100vw',
        'severity': 'warning',
        'message': 'width: 100vw includes scrollbar width — use 100% instead. See references/layout-failures.md#LF-33.',
    },
    {
        'id': 'LF-34',
        'name': 'Touch target too small',
        'pattern': r'(?:width|height)\s*:\s*(\d+)px',
        'severity': 'warning',
        'message': 'Element smaller than 44px — touch target too small. Minimum 44×44px. See references/layout-failures.md#LF-34.',
        'value_check': lambda m: 0 < int(m.group(1)) < 44,
    },
    {
        'id': 'LF-49',
        'name': '!important escalation',
        'pattern': r'!important',
        'severity': 'warning',
        'message': '!important detected — use cascade layers (@layer) instead. See references/layout-failures.md#LF-49.',
    },
    {
        'id': 'LF-50',
        'name': 'Inline styles',
        'pattern': r'style\s*=\s*"[^"]{20,}"',
        'severity': 'info',
        'message': 'Inline style attribute with 20+ chars — prefer classes + CSS custom properties. See references/layout-failures.md#LF-50.',
    },
    {
        'id': 'LF-37',
        'name': 'Label not associated with input',
        'pattern': r'<input[^>]*(?!.*(?:aria-label|aria-labelledby))[^>]*>',
        'severity': 'warning',
        'message': 'Input without aria-label or paired <label>. See references/layout-failures.md#LF-37.',
        'conditional': lambda content: '<label' not in content,
    },
    {
        'id': 'LF-45',
        'name': 'Image without dimensions (layout shift)',
        'pattern': r'<img(?![^>]*(?:width|aspect-ratio))[^>]*>',
        'severity': 'warning',
        'message': '<img> without width/height or aspect-ratio — causes layout shift (CLS). See references/layout-failures.md#LF-45.',
    },
]



def check_semantic_html(content):
    """Check for semantic HTML usage."""
    issues = []
    
    # Check for div with onClick (should be button)
    if re.search(r'<div[^>]*onClick', content):
        issues.append({
            'rule': 'semantic-html',
            'severity': 'error',
            'message': '<div onClick> detected. Use <button> for interactive elements.',
        })
    
    # Check for div with class="heading" (should be h1-h6)
    if re.search(r'<div[^>]*class="[^"]*heading', content, re.IGNORECASE):
        issues.append({
            'rule': 'semantic-html',
            'severity': 'warning',
            'message': '<div class="heading"> detected. Use <h1>-<h6> for headings.',
        })
    
    # Check for landmarks
    if not re.search(r'<(main|nav|header|footer)[\s>]', content):
        issues.append({
            'rule': 'semantic-html',
            'severity': 'warning',
            'message': 'No landmark elements (<main>, <nav>, <header>, <footer>) found.',
        })
    
    return issues

def check_focus_management(content):
    """Check for focus-visible usage."""
    issues = []
    
    if 'outline' in content and 'focus-visible' not in content:
        issues.append({
            'rule': 'focus-management',
            'severity': 'warning',
            'message': 'outline styles present but no :focus-visible rules. Add :focus-visible for keyboard users.',
        })
    
    return issues

def check_responsive(content):
    """Check for responsive design."""
    issues = []
    
    # Check for mobile-first breakpoints
    has_min_width = bool(re.search(r'min-width:\s*\d+', content))
    has_max_width = bool(re.search(r'max-width:\s*\d+', content))
    has_tailwind_sm = bool(re.search(r'\bsm:', content))
    has_tailwind_max = bool(re.search(r'max-\w+:', content))
    
    if has_max_width and not has_min_width:
        issues.append({
            'rule': 'responsive',
            'severity': 'warning',
            'message': 'Desktop-first media queries (max-width) detected. Use mobile-first (min-width).',
        })
    
    return issues

def check_eight_states(content):
    """Check for 8-state coverage on data-bound components."""
    issues = []
    
    # Heuristic: if component fetches data (useQuery, useEffect fetch, loading state),
    # check for empty/error states
    is_data_bound = bool(re.search(r'useQuery|useSWR|useEffect.*fetch|isLoading|isError', content))
    
    if is_data_bound:
        has_empty = bool(re.search(r'length\s*===\s*0|\.length\s*<\s*1|empty|no\s+\w+\s+yet', content, re.IGNORECASE))
        has_loading = bool(re.search(r'loading|isLoading|skeleton|spinner', content, re.IGNORECASE))
        has_error = bool(re.search(r'error|isError|catch', content, re.IGNORECASE))
        
        if not has_empty:
            issues.append({
                'rule': 'states',
                'severity': 'error',
                'message': 'Data-bound component missing empty state. See references/states.md.',
            })
        if not has_loading:
            issues.append({
                'rule': 'states',
                'severity': 'error',
                'message': 'Data-bound component missing loading state. Use skeleton for >500ms operations.',
            })
        if not has_error:
            issues.append({
                'rule': 'states',
                'severity': 'error',
                'message': 'Data-bound component missing error state. Show error + retry button.',
            })
    
    return issues

# ─── Runner ───

def check_file(filepath):
    """Run all checks on a single file."""
    try:
        with open(filepath, 'r', encoding='utf-8') as f:
            content = f.read()
    except Exception as e:
        print(f"Error reading {filepath}: {e}", file=sys.stderr)
        return []
    
    lines = content.split('\n')
    all_issues = []
    
    # Anti-pattern checks
    for ap in ANTI_PATTERNS:
        # Check conditional
        if 'conditional' in ap:
            if not ap['conditional'](content):
                continue
        
        # Find matches
        for i, line in enumerate(lines, 1):
            if re.search(ap['pattern'], line, re.IGNORECASE):
                all_issues.append({
                    'file': filepath,
                    'line': i,
                    'rule': ap['id'],
                    'severity': ap['severity'],
                    'message': f"{ap['name']}: {ap['message']}",
                    'context': line.strip()[:80],
                })
    
    # Layout failure checks (from layout-failures.md)
    for lf in LAYOUT_FAILURES:
        # Check skip_if
        if 'skip_if' in lf and lf['skip_if'](content):
            continue
        # Check conditional
        if 'conditional' in lf:
            if not lf['conditional'](content):
                continue
        
        # Find matches
        for i, line in enumerate(lines, 1):
            matches = list(re.finditer(lf['pattern'], line, re.IGNORECASE))
            for m in matches:
                # Check value_check if present
                if 'value_check' in lf:
                    if not lf['value_check'](m):
                        continue
                all_issues.append({
                    'file': filepath,
                    'line': i,
                    'rule': lf['id'],
                    'severity': lf['severity'],
                    'message': f"{lf['name']}: {lf['message']}",
                    'context': line.strip()[:80],
                })
    
    # Structural checks
    for issue in check_semantic_html(content):
        issue['file'] = filepath
        issue['line'] = 0
        all_issues.append(issue)
    
    for issue in check_focus_management(content):
        issue['file'] = filepath
        issue['line'] = 0
        all_issues.append(issue)
    
    for issue in check_responsive(content):
        issue['file'] = filepath
        issue['line'] = 0
        all_issues.append(issue)
    
    for issue in check_eight_states(content):
        issue['file'] = filepath
        issue['line'] = 0
        all_issues.append(issue)
    
    return all_issues

def main():
    parser = argparse.ArgumentParser(description='Validate generated UI output')
    parser.add_argument('files', nargs='*', help='Files to check')
    parser.add_argument('--glob', help='Glob pattern')
    args = parser.parse_args()
    
    files = []
    if args.glob:
        files = glob.glob(args.glob, recursive=True)
    else:
        files = [f for f in args.files if os.path.isfile(f)]
    
    if not files:
        print("No files to check.", file=sys.stderr)
        sys.exit(2)
    
    total_errors = 0
    total_warnings = 0
    all_issues = []
    
    for f in files:
        issues = check_file(f)
        all_issues.extend(issues)
        total_errors += len([i for i in issues if i['severity'] == 'error'])
        total_warnings += len([i for i in issues if i['severity'] == 'warning'])
    
    if not all_issues:
        print(f"✓ {len(files)} file(s) checked. No issues found.")
        sys.exit(0)
    
    print(f"Checked {len(files)} file(s). Found {total_errors} error(s), {total_warnings} warning(s).\n")
    
    for issue in all_issues:
        icon = "❌" if issue['severity'] == 'error' else "⚠️"
        line_info = f":{issue['line']}" if issue['line'] > 0 else ""
        print(f"{icon} {issue['file']}{line_info} [{issue.get('rule', 'unknown')}]")
        print(f"   {issue['message']}")
        if 'context' in issue:
            print(f"   Context: {issue['context']}")
        print()
    
    if total_errors > 0:
        print(f"\n💀 {total_errors} error(s). Fix before shipping.")
        sys.exit(1)
    else:
        print(f"\n⚠️  {total_warnings} warning(s). Review recommended.")
        sys.exit(0)

if __name__ == '__main__':
    main()
