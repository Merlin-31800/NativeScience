// Match the reference PNG size via emulation only. No edits to the page or captured pixels.
export async function emulatePhone(page) {
  const cdp=await page.context().newCDPSession(page);
  await page.setViewportSize({width:440,height:956});
  await cdp.send("Emulation.setDeviceMetricsOverride",{
    width:440,height:956,deviceScaleFactor:3,mobile:true,screenWidth:440,screenHeight:956
  });
  await cdp.send("Emulation.setSafeAreaInsetsOverride",{
    insets:{top:62,bottom:34,left:0,right:0,topMax:62,bottomMax:34}
  });
  await page.waitForTimeout(650);
  const size=await page.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio]);
  if(size.join()!=="440,956,3")throw Error("unexpected viewport "+size);
  return size;
}
