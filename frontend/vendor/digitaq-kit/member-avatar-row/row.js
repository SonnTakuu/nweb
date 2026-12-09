/* Digitaq Kit · ui.member-avatar-row (proposal) */
window.DQMemberRow=function(host,options){
 const {members,open,remove,moreLabel,addLabel,emptyText,plus}=options;
 if(host._dqObserver)host._dqObserver.disconnect();
 function paint(){const cap=Math.max(2,Math.floor((host.clientWidth+4)/56));const visible=members.length+1<=cap?members:members.slice(0,cap-2);host.replaceChildren();
 function item(label,html,cls,click){const item=document.createElement('span'),button=document.createElement('button'),caption=document.createElement('small');item.className='dq-mritem';button.type='button';button.className='press '+cls;button.setAttribute('aria-label',label);button.innerHTML=html;button.onclick=()=>click(button);caption.textContent=label;item.append(button,caption);host.append(item);return button}
 visible.forEach(u=>{const b=item(u.displayName,u.html,'dq-mrface',anchor=>remove(u.id,anchor));b.setAttribute('aria-haspopup','menu')});
 const n=members.length-visible.length;if(n)item(moreLabel(n),'+'+n,'cap dq-mrmore',open);item(addLabel,plus,'round dq-mradd',open);
 if(!members.length&&emptyText){const note=document.createElement('span');note.className='dq-mrempty';note.textContent=emptyText;host.append(note)}}
 host.classList.add('dq-member-row');paint();let width=host.clientWidth;host._dqObserver=new ResizeObserver(()=>{if(width!==host.clientWidth){width=host.clientWidth;paint()}});host._dqObserver.observe(host)
};
