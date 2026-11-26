import { onMounted } from 'vue';

export function useDarkMode() {
  function apply() {
    const stored = localStorage.getItem('learn-anything-theme');
    // 未显式选择时默认深色：整页纯白长时间阅读刺眼
    const isDark = stored ? stored === 'dark' : true;
    document.documentElement.classList.toggle('dark', isDark);
  }

  onMounted(apply);
}
