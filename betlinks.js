/* Off Tackle Analytics - sportsbook bet-slip links.
   The Odds API gives one single-selection link per leg. These helpers join every leg's
   link into one multi-leg link for the books that accept one, so the whole parlay lands
   on the slip instead of just the first leg.
     DraftKings: ?outcomes=A+B+C          (ids keep their %23 encoding)
     FanDuel:    addToBetslip?marketId[0]=..&selectionId[0]=..&marketId[1]=..
     BetMGM:     ?options=A,B,C&type=Combo (not for 2+ legs from the same game)
     Caesars:    ?selectionIds=a,b,c&dl=betslip
   A book whose links don't match its pattern returns null, and the page falls back to
   "Add each leg". */
(function(){
  function param(u,name){var m=new RegExp("[?&]"+name+"=([^&#]+)").exec(u||"");return m?m[1]:null}
  function base(u){return (u||"").split("?")[0].replace(/\/+$/,"")}
  function all(links,name){var out=[];for(var i=0;i<links.length;i++){var v=param(links[i],name);if(!v)return null;out.push(v)}return out}

  window.combineBetLinks=function(bk,links,gameIds){
    if(!links||links.length<2)return null;
    if(bk==="DK"){
      var o=all(links,"outcomes");if(!o)return null;
      return "https://sportsbook.draftkings.com/?outcomes="+o.join("+");
    }
    if(bk==="FD"){
      var ps=[],b=null;
      for(var i=0;i<links.length;i++){
        var m=/^(.*)\/addToBetslip\?marketId=([^&]+)&selectionId=([^&]+)/.exec(links[i]||"");
        if(!m)return null;b=m[1];ps.push("marketId["+i+"]="+m[2]+"&selectionId["+i+"]="+m[3]);
      }
      return b+"/addToBetslip?"+ps.join("&");
    }
    if(bk==="MGM"){
      /* Same-game legs need BetMGM's own SGP group id, which we don't have. */
      if(gameIds){var seen={};for(var j=0;j<gameIds.length;j++){if(seen[gameIds[j]])return null;seen[gameIds[j]]=1}}
      if(links[0].indexOf("{state}")>=0)return null;
      var op=all(links,"options");if(!op)return null;
      return base(links[0])+"?options="+op.join(",")+"&type=Combo";
    }
    if(bk==="CZR"){
      var s=all(links,"selectionIds");if(!s)return null;
      return base(links[0])+"/?selectionIds="+s.join(",")+"&dl=betslip";
    }
    return null;
  };

  /* BetMGM links come with a {state} placeholder. Fill it from the visitor's saved state,
     or send them to the book's home page if we don't know it. */
  window.fixBetLink=function(u,home){
    if(!u)return home;
    if(u.indexOf("{state}")<0)return u;
    var st="";try{st=localStorage.getItem("prstate")||""}catch(e){}
    return st?u.replace("{state}",st.toLowerCase()):home;
  };
})();
