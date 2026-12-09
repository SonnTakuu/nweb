/* 副标题若是键盘快捷键（⌘⌥⇧⌃ 开头，或 空格／Esc／↩／Tab 这类单键），标成 small.mkey：触屏（没有鼠标悬停、粗指针）上不显示——
   iOS 的长按菜单不写快捷键（webkit-duo 12-01，Sora 文书列表长按菜单在 iPhone／Duo 上写着「⌘C」「空格」） */
function mrowSc(s){return /^\s*([⌘⌥⇧⌃]|(空格|Space|Esc|↩|⏎|Tab|Delete|⌫)\s*$)/.test(String(s))}
function mrow(a,ic,t,sub){return"<button "+a+'><span class="mk" aria-hidden="true">'+CHK+'</span><span class="mi" aria-hidden="true">'+(ic||"")+'</span><span class="mt">'+t+(sub?(mrowSc(sub)?'<small class="mkey">':"<small>")+sub+"</small>":"")+"</span></button>"}
