// Drag and drop for the board (lists carry data-status) and sprint planning (lists carry data-sprint).
// Without JavaScript everything still works through the ticket page.
for (const list of document.querySelectorAll("ul[data-drop]")) {
  Sortable.create(list, {
    group: list.dataset.drop,
    animation: 150,
    delay: 150,
    delayOnTouchOnly: true, // on touch screens a short press starts the drag, so scrolling still works
    onEnd: async ({ item, to }) => {
      const body = new URLSearchParams({
        prev: item.previousElementSibling?.dataset.key ?? "",
        next: item.nextElementSibling?.dataset.key ?? "",
      });
      if (to.dataset.status) body.set("status", to.dataset.status);
      if (to.dataset.sprint) body.set("sprint", to.dataset.sprint);
      const res = await fetch(`/t/${item.dataset.key}/move`, { method: "POST", body });
      if (!res.ok) {
        alert(await res.text());
        location.reload();
        return;
      }
      for (const count of document.querySelectorAll("[data-count-for]")) {
        count.textContent = document.getElementById(count.dataset.countFor).children.length;
      }
    },
  });
}
