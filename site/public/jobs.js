// The examples under "Now describe your own job". The first one also stands in index.html, for a page without scripts.
// Each step says who does it: the AI, code or you.
export const JOBS = [
  {
    name: 'Invoices',
    say: 'Match each supplier invoice with our order. If the price went up, ask accounts. Then post the bill.',
    steps: [['AI', 'Read the invoice'], ['Code', 'Match the order'], ['You', 'Accounts decides'], ['Code', 'Post the bill']],
  },
  {
    name: 'Contracts',
    say: 'Read the date, the term and the fee in each contract. If one is missing, ask legal. Then store the record.',
    steps: [['AI', 'Read the contract'], ['Code', 'Is it complete?'], ['You', 'Legal decides'], ['Code', 'Store the record']],
  },
  {
    name: 'Expenses',
    say: 'Check each receipt against our expense rules. Ask finance about meals over the limit. Then save the claim.',
    steps: [['AI', 'Read the receipt'], ['Code', 'Check the rules'], ['You', 'Finance decides'], ['Code', 'Save the claim']],
  },
  {
    name: 'Orders',
    say: 'Look up each ordered product in our ERP. If one does not exist, ask the order desk. Then create the order.',
    steps: [['AI', 'Read the order'], ['Code', 'Check the ERP'], ['You', 'Order desk decides'], ['Code', 'Create the order']],
  },
  {
    name: 'Support',
    say: 'Draft a reply to each ticket. If it is urgent, ask support first. Then assign the ticket.',
    steps: [['AI', 'Draft a reply'], ['Code', 'Is it urgent?'], ['You', 'Support decides'], ['Code', 'Assign the ticket']],
  },
]
