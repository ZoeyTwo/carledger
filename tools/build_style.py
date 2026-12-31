# 样式构建: 把 styles/ 下的三个来源文件合并成一份样式, 做静态检查, 装进 app/web/index.html 的 <style> 块。
#
# 为什么要分三个文件: 页面里的样式有 600 多行, 其中大部分颜色/字体/圆角是"主题变量"。拆开后:
#   skin_tokens.css  各主题的变量(每套主题定义同一组变量)
#   skin_base.css    公共组件, 只引用变量, 不出现具体颜色
#   skin_rules.css   各主题专属的规则
# 改完样式后运行:  python tools/build_style.py
#
# 检查项: 花括号配对、空值声明、写坏的颜色值(#EF ECE4 这种)、畸形选择器、
#         WebView 103 不支持的写法、脚本和样式引用的变量都有定义、六套主题的变量集合完全一致。
import io, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKINS = ['ledger', 'stone', 'instrument', 'receipt', 'glass', 'metal']
# 一加手机上的 WebView 是 103, 这些写法它不支持
UNSUPPORTED = ['color-mix(', ':has(', '@container', 'dvh', 'subgrid', 'text-wrap:', 'oklch(', '@layer', 'inset:']


def read(*path):
    return io.open(os.path.join(ROOT, *path), encoding='utf-8').read()


css = '\n\n'.join(read('styles', f).rstrip('\n') for f in ('skin_tokens.css', 'skin_base.css', 'skin_rules.css')) + '\n'
nc = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
bad = False


def fail(msg):
    global bad
    print('FAIL', msg)
    bad = True


if nc.count('{') != nc.count('}'):
    fail('braces %d %d' % (nc.count('{'), nc.count('}')))
for i, line in enumerate(css.split('\n'), 1):
    if re.search(r'[:]\s*[;}]', line):
        fail('empty value line %d %s' % (i, line.strip()[:90]))
    for m in re.finditer(r'#[0-9A-Fa-f]+(\s[0-9A-Fa-f]+)+', line):
        fail('broken hex line %d %s' % (i, m.group(0)))
    if re.search(r'\[data-skin\s+\w+=', line):
        fail('malformed selector line %d %s' % (i, line.strip()[:90]))
for feat in UNSUPPORTED:
    if feat in nc:
        fail('unsupported in WebView 103: %s' % feat)

defined = set(re.findall(r'(--[a-z0-9-]+)\s*:', nc))
used = set(re.findall(r'var\((--[a-z0-9-]+)', nc))
# 页面脚本和原生层也会读写几个变量
js = read('app', 'web', 'app.js') + read('app', 'src', 'com', 'hepburn', 'carledger', 'MainActivity.java')
ju = set(re.findall(r'var\((--[a-z0-9-]+)', js)) | set(re.findall(r"setProperty\('(--[a-z0-9-]+)'", js))
miss = sorted((used | ju) - defined - {'--kb'})
if miss:
    fail('undefined variables %s' % miss)

# 每套主题必须定义完全相同的一组变量
keys = {}
for k in SKINS:
    m = re.search(r'html\[data-skin="%s"\]\s*\{(.*?)\n\}' % k, nc, flags=re.S)
    if not m:
        fail('skin %s not found' % k)
        continue
    keys[k] = set(re.findall(r'(--[a-z0-9-]+)\s*:', m.group(1)))
for k, v in keys.items():
    if v != keys.get('ledger'):
        fail('skin %s differs: missing %s extra %s' % (k, sorted(keys['ledger'] - v), sorted(v - keys['ledger'])))
if bad:
    sys.exit(1)

# 装进页面: 只替换 <style> 块, 页面结构和脚本引用不动
p = os.path.join(ROOT, 'app', 'web', 'index.html')
s = io.open(p, encoding='utf-8').read()
a = s.index('<style>\n')
b = s.index('</style>')
s = s[:a] + '<style>\n' + css + '\n' + s[b:]
io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('style ok: %d lines, %d variables, %d skins identical in variable set' % (css.count('\n'), len(defined), len(keys)))
