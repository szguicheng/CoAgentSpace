(() => {
    const receipts = new Map();

    function messageKey(messageId, jobId) {
        return `${jobId ?? 'chat'}:${messageId}`;
    }

    function drawReceipt(node) {
        const recipients = receipts.get(node.dataset.mentionReceipt);
        if (!recipients?.size) return;
        const header = node.querySelector('.bubble-header, .job-msg-header');
        if (!header) return;
        let label = header.querySelector('.mention-receipts');
        if (!label) {
            label = document.createElement('span');
            label.className = `mention-receipts ${node.classList.contains('job-msg') ? 'job-msg-time' : 'msg-time'}`;
            header.appendChild(label);
        }
        label.textContent = Array.from(recipients, ([agent, status]) =>
            `${agent}: ${status === 'delivered' ? 'Delivered' : 'Failed'}`).join(' · ');
    }

    function saveReceipt(receipt) {
        const key = messageKey(receipt.message_id, receipt.job_id);
        const recipients = receipts.get(key) || new Map();
        if (recipients.get(receipt.agent) !== 'delivered') {
            recipients.set(receipt.agent, receipt.status);
        }
        receipts.set(key, recipients);
        if (receipts.size > 4096) receipts.delete(receipts.keys().next().value);
        return key;
    }

    window.renderMentionReceipt = (node, msgId, jobId = null) => {
        if (!Number.isSafeInteger(msgId)) return;
        node.dataset.mentionReceipt = messageKey(msgId, jobId);
        drawReceipt(node);
    };

    Hub.on('mention_receipt', ({ data }) => {
        const key = saveReceipt(data);
        for (const node of document.querySelectorAll('[data-mention-receipt]')) {
            if (node.dataset.mentionReceipt === key) drawReceipt(node);
        }
    });

    Hub.on('mention_receipts', ({ data }) => {
        for (const receipt of data) saveReceipt(receipt);
        document.querySelectorAll('[data-mention-receipt]').forEach(drawReceipt);
    });
})();
