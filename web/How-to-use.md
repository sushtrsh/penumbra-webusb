# How to Use (Android, Chromium Browser: Chrome/Brave)

## Preparation

1. Open Chrome/Brave and type `chrome://flags` in the address bar.
2. Search for **"Automatically detach USB kernel drivers"** and set it to **Enabled**.
3. Restart the browser.
4. Turn off your phone (or leave it as is if it is already off/bricked).

---

## A. Phone in Normal State

1. Load the **DA**, then click **Connect**.
2. Enable **OTG**.
3. Hold **Volume Down** while plugging in the USB cable.
4. When **MTxxxx Preloader** appears: tap it, click **Connect**, then **OK**.
   > It is normal for the phone to boot into charger mode 1-2 times.
5. If it enters charger mode: unplug the USB cable, leave the phone off, then repeat from step 3.

If the **Load Partition** button is enabled, the connection is successful.

---

## B. Phone in Bricked State

1. Let the phone keep restarting continuously (bootloop).
2. Load the **DA**, then click **Connect**.
3. Wait until the phone screen goes dark or the **"orange state"** text disappears.
4. Plug in the USB cable while holding **Volume Down**, select **MTxxxx Preloader**, click **Connect**, then **OK**.
   > The phone may restart 1-2 times when you click OK.
5. If it still doesn't work, repeat from step 3.

If the **Load Partition** button is enabled, the connection is successful.
