(() => {
  const menu=document.querySelector('.chart-export'),tableContainer=document.getElementById('chart-data-table');
  const parties=()=>[...document.querySelectorAll('.party-edit-row')].map(row=>({name:row.querySelector('input[type=text]').value,seats:Number(row.querySelector('input[type=number]').value)||0}));
  function table(){const node=UI.el('table'),head=UI.el('thead'),row=UI.el('tr');row.append(UI.el('th','','Strana'),UI.el('th','','Mandáty'));head.append(row);node.append(head);const body=UI.el('tbody');parties().forEach(p=>{const line=UI.el('tr');line.append(UI.el('td','',p.name),UI.el('td','',p.seats));body.append(line);});node.append(body);return node;}
  function download(blob,extension){const url=URL.createObjectURL(blob),link=UI.el('a');link.href=url;link.download=`mandaty-${document.getElementById('source').value.replace(/[^\p{L}\p{N}]+/gu,'-')}.${extension}`;link.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}
  function svg(){const node=document.querySelector('#parliament svg')?.cloneNode(true);if(!node)throw new Error('Najprv načítajte prieskum.');node.setAttribute('xmlns','http://www.w3.org/2000/svg');node.setAttribute('width','1280');node.setAttribute('height','752');node.setAttribute('viewBox','0 -60 640 376');const title=document.createElementNS('http://www.w3.org/2000/svg','text');title.setAttribute('x','24');title.setAttribute('y','-24');title.setAttribute('fill','#17243c');title.setAttribute('font-family','Arial, sans-serif');title.setAttribute('font-size','17');title.textContent=`Mandáty — ${document.getElementById('source').value}`;node.append(title);return new Blob([new XMLSerializer().serializeToString(node)],{type:'image/svg+xml;charset=utf-8'});}
  menu.addEventListener('click',async event=>{
    const type=event.target.closest('[data-export]')?.dataset.export;if(!type)return;menu.open=false;
    try{
      if(type==='table'){tableContainer.hidden=!tableContainer.hidden;tableContainer.replaceChildren(table());return;}
      if(type==='fullscreen'){await document.querySelector('.parliament-panel').requestFullscreen();return;}
      if(type==='print'){document.body.classList.add('printing-chart');try{window.print();}finally{document.body.classList.remove('printing-chart');}return;}
      if(type==='csv'){const quote=value=>`"${String(value).replace(/"/g,'""')}"`;download(new Blob(['\ufeff'+[['Strana','Mandáty'],...parties().map(p=>[/^[=+\-@]/.test(p.name)?`'${p.name}`:p.name,p.seats])].map(row=>row.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}),'csv');return;}
      if(type==='xls'){download(new Blob(['\ufeff<html><head><meta charset="utf-8"></head><body>'+table().outerHTML+'</body></html>'],{type:'application/vnd.ms-excel;charset=utf-8'}),'xls');return;}
      const imageBlob=svg();if(type==='svg'){download(imageBlob,'svg');return;}
      const image=new Image(),url=URL.createObjectURL(imageBlob);image.src=url;try{await image.decode();const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=752;const context=canvas.getContext('2d');context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height);context.drawImage(image,0,0);const blob=await new Promise(resolve=>canvas.toBlob(resolve,`image/${type}`,.95));if(!blob)throw new Error('Obrázok sa nepodarilo vytvoriť.');download(blob,type==='jpeg'?'jpg':'png');}finally{URL.revokeObjectURL(url);}
    }catch(error){UI.toast(error.message);}
  });
  document.addEventListener('click',event=>{if(!menu.contains(event.target))menu.open=false;});
  new MutationObserver(()=>{if(!tableContainer.hidden)tableContainer.replaceChildren(table());}).observe(document.getElementById('party-selection'),{childList:true});
})();
