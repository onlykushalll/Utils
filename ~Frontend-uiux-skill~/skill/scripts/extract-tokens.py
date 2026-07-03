#!/usr/bin/env python3
"""
extract-tokens.py — Extract design tokens from an existing codebase.

Detects:
1. CSS custom properties (:root { --primary: ... })
2. Tailwind config (tailwind.config.js theme.extend)
3. CSS-in-JS theme objects (styled-components, emotion)
4. W3C Design Tokens JSON files (tokens.json)

Outputs a tokens.md summary the skill can load.

Usage:
    python3 extract-tokens.py /path/to/project
    python3 extract-tokens.py . --output tokens.md
"""
import os
import re
import sys
import json
import glob
import argparse
from pathlib import Path

def extract_css_custom_properties(content):
    """Extract CSS custom properties from :root or any selector."""
    tokens = {}
    # Match :root { --key: value; } or [data-theme] { --key: value; }
    # Also match any { --key: value; }
    pattern = r'(?:^|[\s{])(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);'
    for m in re.finditer(pattern, content):
        name = m.group(1)
        value = m.group(2).strip()
        tokens[name] = value
    return tokens

def extract_tailwind_config(content):
    """Extract theme.extend from tailwind.config.js."""
    tokens = {}
    
    # Extract colors
    color_match = re.search(r'colors\s*:\s*\{([^}]+)\}', content, re.DOTALL)
    if color_match:
        color_block = color_match.group(1)
        for m in re.finditer(r"['\"]?([a-zA-Z0-9-_]+)['\"]?\s*:\s*\{([^}]+)\}", color_block):
            name = m.group(1)
            shades = m.group(2)
            for sm in re.finditer(r"['\"]?(\d+)['\"]?\s*:\s*['\"]([^'\"]+)['\"]", shades):
                tokens[f'--{name}-{sm.group(1)}'] = sm.group(2)
        # Also flat colors
        for m in re.finditer(r"['\"]?([a-zA-Z0-9-_]+)['\"]?\s*:\s*['\"]([^'\"]+)['\"]", color_block):
            name = m.group(1)
            if name not in ['DEFAULT']:
                tokens[f'--{name}'] = m.group(2)
    
    # Extract fontFamily
    font_match = re.search(r'fontFamily\s*:\s*\{([^}]+)\}', content, re.DOTALL)
    if font_match:
        for m in re.finditer(r"['\"]?([a-zA-Z0-9-_]+)['\"]?\s*:\s*\[([^\]]+)\]", font_match.group(1)):
            name = m.group(1)
            fonts = m.group(2)
            tokens[f'--font-{name}'] = fonts.replace("'", "").replace('"', '').strip()
    
    # Extract borderRadius
    radius_match = re.search(r'borderRadius\s*:\s*\{([^}]+)\}', content, re.DOTALL)
    if radius_match:
        for m in re.finditer(r"['\"]?([a-zA-Z0-9-_]+)['\"]?\s*:\s*['\"]([^'\"]+)['\"]", radius_match.group(1)):
            tokens[f'--radius-{m.group(1)}'] = m.group(2)
    
    return tokens

def extract_cssinjs_theme(content):
    """Extract theme object from CSS-in-JS (styled-components, emotion)."""
    tokens = {}
    # Look for theme = { colors: { ... }, fonts: { ... } }
    # This is heuristic — JS parsing is hard with regex
    
    color_match = re.search(r'colors\s*:\s*\{([^}]+)\}', content, re.DOTALL)
    if color_match:
        for m in re.finditer(r"['\"]?([a-zA-Z0-9-_]+)['\"]?\s*:\s*['\"]([^'\"]+)['\"]", color_match.group(1)):
            tokens[f'--color-{m.group(1)}'] = m.group(2)
    
    font_match = re.search(r'fonts\s*:\s*\{([^}]+)\}', content, re.DOTALL)
    if font_match:
        for m in re.finditer(r"['\"]?([a-zA-Z0-9-_]+)['\"]?\s*:\s*['\"]([^'\"]+)['\"]", font_match.group(1)):
            tokens[f'--font-{m.group(1)}'] = m.group(2)
    
    return tokens

def extract_w3c_tokens_json(content):
    """Parse W3C Design Tokens Format JSON."""
    tokens = {}
    try:
        data = json.loads(content)
        def walk(obj, prefix=''):
            if isinstance(obj, dict):
                if 'value' in obj:
                    tokens[prefix.rstrip('-')] = obj['value']
                else:
                    for k, v in obj.items():
                        walk(v, f'{prefix}{k}-')
        walk(data)
    except json.JSONDecodeError:
        pass
    return tokens

def scan_project(project_path):
    """Scan project for all token sources. Returns dict of tokens by source."""
    all_tokens = {
        'css': {},
        'tailwind': {},
        'cssinjs': {},
        'tokens_json': {},
    }
    
    # Find CSS files
    css_files = glob.glob(os.path.join(project_path, '**/*.css'), recursive=True)
    css_files += glob.glob(os.path.join(project_path, '**/*.scss'), recursive=True)
    for f in css_files:
        try:
            with open(f, 'r', encoding='utf-8') as fh:
                content = fh.read()
            tokens = extract_css_custom_properties(content)
            if tokens:
                all_tokens['css'].update(tokens)
        except:
            pass
    
    # Find Tailwind config
    tw_files = [
        os.path.join(project_path, 'tailwind.config.js'),
        os.path.join(project_path, 'tailwind.config.ts'),
        os.path.join(project_path, 'tailwind.config.mjs'),
    ]
    for f in tw_files:
        if os.path.exists(f):
            try:
                with open(f, 'r', encoding='utf-8') as fh:
                    content = fh.read()
                tokens = extract_tailwind_config(content)
                all_tokens['tailwind'].update(tokens)
            except:
                pass
    
    # Find CSS-in-JS theme files
    js_files = glob.glob(os.path.join(project_path, '**/theme.{js,ts,tsx,jsx}'), recursive=True)
    js_files += glob.glob(os.path.join(project_path, '**/themes/*.{js,ts}'), recursive=True)
    for f in js_files:
        try:
            with open(f, 'r', encoding='utf-8') as fh:
                content = fh.read()
            tokens = extract_cssinjs_theme(content)
            if tokens:
                all_tokens['cssinjs'].update(tokens)
        except:
            pass
    
    # Find tokens.json (W3C format)
    json_files = glob.glob(os.path.join(project_path, '**/tokens.json'), recursive=True)
    json_files += glob.glob(os.path.join(project_path, '**/*.tokens.json'), recursive=True)
    for f in json_files:
        try:
            with open(f, 'r', encoding='utf-8') as fh:
                content = fh.read()
            tokens = extract_w3c_tokens_json(content)
            if tokens:
                all_tokens['tokens_json'].update(tokens)
        except:
            pass
    
    return all_tokens

def generate_tokens_md(all_tokens, project_path):
    """Generate a markdown summary of extracted tokens."""
    lines = [
        f"# Design Tokens — Extracted from {project_path}",
        "",
        f"Generated by `extract-tokens.py`. These tokens were detected in the existing codebase.",
        f"Use these exact token names in generated code.",
        "",
    ]
    
    total = sum(len(t) for t in all_tokens.values())
    if total == 0:
        lines.append("⚠️  No existing design tokens found. This is a greenfield project.")
        lines.append("Pick an aesthetic register from `references/aesthetics.md` and generate a new token set.")
        return '\n'.join(lines)
    
    lines.append(f"**Total tokens found: {total}**")
    lines.append("")
    
    # CSS custom properties
    if all_tokens['css']:
        lines.append("## CSS Custom Properties")
        lines.append("")
        lines.append("| Token | Value |")
        lines.append("|---|---|")
        for name, value in sorted(all_tokens['css'].items()):
            lines.append(f"| `{name}` | `{value}` |")
        lines.append("")
    
    # Tailwind
    if all_tokens['tailwind']:
        lines.append("## Tailwind Config")
        lines.append("")
        lines.append("| Token | Value |")
        lines.append("|---|---|")
        for name, value in sorted(all_tokens['tailwind'].items()):
            lines.append(f"| `{name}` | `{value}` |")
        lines.append("")
    
    # CSS-in-JS
    if all_tokens['cssinjs']:
        lines.append("## CSS-in-JS Theme")
        lines.append("")
        lines.append("| Token | Value |")
        lines.append("|---|---|")
        for name, value in sorted(all_tokens['cssinjs'].items()):
            lines.append(f"| `{name}` | `{value}` |")
        lines.append("")
    
    # W3C tokens.json
    if all_tokens['tokens_json']:
        lines.append("## W3C Design Tokens (tokens.json)")
        lines.append("")
        lines.append("| Token | Value |")
        lines.append("|---|---|")
        for name, value in sorted(all_tokens['tokens_json'].items()):
            lines.append(f"| `{name}` | `{value}` |")
        lines.append("")
    
    # Recommendations
    lines.append("## Recommendations")
    lines.append("")
    
    # Check for indigo/purple defaults
    default_colors = ['indigo', 'purple', 'violet', '#4f46e5', '#6366f1', '#8b5cf6']
    found_defaults = []
    for source_tokens in all_tokens.values():
        for name, value in source_tokens.items():
            for dc in default_colors:
                if dc.lower() in str(value).lower():
                    found_defaults.append((name, value, dc))
    
    if found_defaults:
        lines.append("⚠️  **Default Tailwind colors detected.** Consider replacing with brand-specific OKLCH values:")
        lines.append("")
        for name, value, dc in found_defaults[:10]:
            lines.append(f"- `{name}: {value}` (contains `{dc}`)")
        lines.append("")
    
    # Check for dark mode
    has_dark = any('dark' in str(v).lower() or 'prefers-color-scheme' in str(v).lower()
                   for source_tokens in all_tokens.values() for v in source_tokens.values())
    if not has_dark:
        lines.append("⚠️  **No dark mode tokens detected.** Add `prefers-color-scheme: dark` variants.")
        lines.append("")
    
    return '\n'.join(lines)

def main():
    parser = argparse.ArgumentParser(description='Extract design tokens from a codebase')
    parser.add_argument('project', help='Path to project root')
    parser.add_argument('--output', '-o', default='tokens.md', help='Output file (default: tokens.md)')
    args = parser.parse_args()
    
    if not os.path.isdir(args.project):
        print(f"Error: {args.project} is not a directory", file=sys.stderr)
        sys.exit(2)
    
    all_tokens = scan_project(args.project)
    markdown = generate_tokens_md(all_tokens, args.project)
    
    output_path = args.output
    with open(output_path, 'w', encoding='utf-8') as f:
        f.write(markdown)
    
    total = sum(len(t) for t in all_tokens.values())
    print(f"✓ Extracted {total} token(s) from {args.project}")
    print(f"  CSS custom properties: {len(all_tokens['css'])}")
    print(f"  Tailwind config: {len(all_tokens['tailwind'])}")
    print(f"  CSS-in-JS theme: {len(all_tokens['cssinjs'])}")
    print(f"  W3C tokens.json: {len(all_tokens['tokens_json'])}")
    print(f"  Output: {output_path}")
    
    if total == 0:
        print("\n⚠️  No tokens found — greenfield project. Use references/aesthetics.md to pick a register.")
        sys.exit(0)
    
    sys.exit(0)

if __name__ == '__main__':
    main()
