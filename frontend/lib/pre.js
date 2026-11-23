/* 给套件里的片段用的小工具 */
var DQ={glassUp:function(){[].forEach.call(document.querySelectorAll(".glass"),function(el){window.dqLens&&dqLens(el)});window.dqTone&&dqTone()},
 toast:function(t){var d=document.createElement("div");d.className="glass cap toast";d.textContent=t;document.getElementById("app").appendChild(d);DQ.glassUp();setTimeout(function(){d.remove()},1600)},
 ov:function(h){document.getElementById("ov").innerHTML=h;DQ.glassUp()},shut:function(){document.getElementById("ov").innerHTML="";window.dqTone&&dqTone()}};
